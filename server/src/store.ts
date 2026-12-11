/**
 * SQLite 영속 계층 (node:sqlite DatabaseSync). 동기 API.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Message, MessageStatus, Room, RoomGithubLink, RoomMode } from '../../shared/protocol';

export interface AgentOverride {
  name?: string;
  enabled?: boolean;
  model?: string;
  effort?: string;
  systemPrompt?: string;
  color?: string;
}

type Row = Record<string, unknown>;

function parseJsonArray(v: unknown): string[] {
  try {
    const a = JSON.parse(String(v ?? '[]'));
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
}

function rowToRoom(r: Row): Room {
  const room: Room = {
    id: String(r.id),
    name: String(r.name),
    mode: (r.mode === 'auto' ? 'auto' : 'manual') as RoomMode,
    agentIds: parseJsonArray(r.agent_ids),
    maxAutoTurns: Number(r.max_auto_turns),
    createdAt: Number(r.created_at),
  };
  if (r.topic != null) room.topic = String(r.topic);
  if (r.dev_mode != null && Number(r.dev_mode) !== 0) room.devMode = true;
  if (r.dev_repo != null && String(r.dev_repo)) room.devRepo = String(r.dev_repo);
  if (r.github_repo != null && r.github_issue != null) {
    const gh: RoomGithubLink = {
      repo: String(r.github_repo),
      issueNumber: Number(r.github_issue),
      url: String(r.github_url ?? ''),
    };
    if (r.github_last_sync != null) gh.lastSyncAt = Number(r.github_last_sync);
    if (r.github_error != null) gh.error = String(r.github_error);
    room.github = gh;
  }
  return room;
}

function rowToMessage(r: Row): Message {
  const m: Message = {
    id: String(r.id),
    roomId: String(r.room_id),
    authorType: r.author_type as Message['authorType'],
    authorId: String(r.author_id),
    content: String(r.content ?? ''),
    status: r.status as MessageStatus,
    mentions: parseJsonArray(r.mentions),
    createdAt: Number(r.created_at),
  };
  if (r.error != null) m.error = String(r.error);
  if (r.author_name != null) m.authorName = String(r.author_name);
  if (r.source === 'github') m.source = 'github';
  if (r.external_url != null) m.externalUrl = String(r.external_url);
  return m;
}

/** 코드에서 없앤 에이전트 id. 서버 시작 시 DB 에 남은 흔적(방 참가자·설정·메시지)을 지운다. */
const RETIRED_AGENT_IDS = ['gemini', 'gemini-api'];

export class Store {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        topic TEXT,
        mode TEXT NOT NULL DEFAULT 'manual',
        agent_ids TEXT NOT NULL DEFAULT '[]',
        max_auto_turns INTEGER NOT NULL DEFAULT 8,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        author_type TEXT NOT NULL,
        author_id TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        error TEXT,
        mentions TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, seq);
      CREATE TABLE IF NOT EXISTS agent_settings (
        id TEXT PRIMARY KEY,
        name TEXT,
        enabled INTEGER,
        model TEXT,
        system_prompt TEXT,
        color TEXT
      );
      -- GitHub 동기화 기록: out = 방 메시지 → 댓글 (comment_id NULL 이면 대기), in = 댓글 → 방 메시지
      CREATE TABLE IF NOT EXISTS github_sync (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        room_id TEXT NOT NULL,
        direction TEXT NOT NULL,
        status TEXT NOT NULL,
        comment_id INTEGER UNIQUE,
        attempts INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_github_sync_room ON github_sync(room_id, direction, status, seq);
    `);
    // 기존 DB 마이그레이션: 없는 컬럼만 추가
    this.addColumns('rooms', {
      github_repo: 'TEXT',
      github_issue: 'INTEGER',
      github_url: 'TEXT',
      github_last_sync: 'INTEGER',
      github_error: 'TEXT',
      github_since: 'TEXT',
      dev_repo: 'TEXT',
      dev_mode: 'INTEGER',
    });
    this.addColumns('messages', { author_name: 'TEXT', source: 'TEXT', external_url: 'TEXT' });
    this.addColumns('agent_settings', { effort: 'TEXT' });
    this.purgeRetiredAgents(dbPath);
  }

  /**
   * 없앤 에이전트(RETIRED_AGENT_IDS)의 흔적을 DB 에서 지운다: 방 참가자 목록, 에이전트 설정, 그 에이전트가 쓴 메시지.
   * 지울 것이 없으면 아무것도 하지 않으므로 매번 실행해도 된다.
   * 메시지를 지우기 전에 DB 전체를 `<app.db>.before-agent-removal.bak` 로 한 번 복사해 둔다. 복사에 실패하면 메시지는 지우지 않는다.
   */
  private purgeRetiredAgents(dbPath: string) {
    const ids = RETIRED_AGENT_IDS;
    const marks = ids.map(() => '?').join(', ');
    const msgWhere = `author_type = 'agent' AND author_id IN (${marks})`;
    const msgCount = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE ${msgWhere}`).get(...ids) as Row).n);
    const settingCount = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM agent_settings WHERE id IN (${marks})`).get(...ids) as Row).n);
    const rooms: { id: string; next: string }[] = [];
    for (const r of this.db.prepare(`SELECT id, agent_ids FROM rooms`).all() as Row[]) {
      let list: unknown;
      try {
        list = JSON.parse(String(r.agent_ids));
      } catch {
        continue;
      }
      if (!Array.isArray(list)) continue;
      const kept = list.filter((x) => !ids.includes(String(x)));
      if (kept.length !== list.length) rooms.push({ id: String(r.id), next: JSON.stringify(kept) });
    }
    if (msgCount === 0 && settingCount === 0 && rooms.length === 0) return;

    let deleteMessages = msgCount > 0;
    if (deleteMessages) {
      const backup = `${dbPath}.before-agent-removal.bak`;
      try {
        if (!fs.existsSync(backup)) this.db.prepare(`VACUUM INTO ?`).run(backup);
      } catch (e) {
        deleteMessages = false;
        console.error(`[store] 백업(${backup}) 실패 — 없앤 에이전트의 메시지는 지우지 않습니다:`, e);
      }
    }

    this.db.exec('BEGIN');
    try {
      const setRoom = this.db.prepare(`UPDATE rooms SET agent_ids = ? WHERE id = ?`);
      for (const r of rooms) setRoom.run(r.next, r.id);
      this.db.prepare(`DELETE FROM agent_settings WHERE id IN (${marks})`).run(...ids);
      if (deleteMessages) {
        // 아직 GitHub 에 올리지 않은 대기 기록만 지운다. 이미 올린 댓글의 기록은 남겨야 그 댓글을 다시 가져오지 않는다.
        this.db
          .prepare(
            `DELETE FROM github_sync WHERE direction = 'out' AND status = 'pending' AND message_id IN (SELECT id FROM messages WHERE ${msgWhere})`,
          )
          .run(...ids);
        this.db.prepare(`DELETE FROM messages WHERE ${msgWhere}`).run(...ids);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    console.log(
      `[store] 없앤 에이전트(${ids.join(', ')}) 정리: 방 ${rooms.length}개의 참가자 목록, 설정 ${settingCount}개, 메시지 ${deleteMessages ? msgCount : 0}개 삭제`,
    );
  }

  private addColumns(table: string, cols: Record<string, string>) {
    const have = new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((r) => String(r.name)));
    for (const [name, type] of Object.entries(cols)) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }

  /** 서버 시작 시: 이전 프로세스에서 끊긴 스트리밍 메시지를 cancelled 로 */
  cancelDanglingStreams(): number {
    const r = this.db.prepare(`UPDATE messages SET status = 'cancelled' WHERE status = 'streaming'`).run();
    return Number(r.changes);
  }

  close() {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }

  /* ---------- rooms ---------- */

  listRooms(): Room[] {
    return (this.db.prepare(`SELECT * FROM rooms ORDER BY created_at, rowid`).all() as Row[]).map(rowToRoom);
  }

  getRoom(id: string): Room | undefined {
    const r = this.db.prepare(`SELECT * FROM rooms WHERE id = ?`).get(id) as Row | undefined;
    return r ? rowToRoom(r) : undefined;
  }

  insertRoom(room: Room) {
    this.db
      .prepare(
        `INSERT INTO rooms (id, name, topic, mode, agent_ids, max_auto_turns, created_at, dev_repo, dev_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(room.id, room.name, room.topic ?? null, room.mode, JSON.stringify(room.agentIds), room.maxAutoTurns, room.createdAt, room.devRepo ?? null, room.devMode ? 1 : 0);
  }

  updateRoom(room: Room) {
    this.db
      .prepare(`UPDATE rooms SET name = ?, topic = ?, mode = ?, agent_ids = ?, max_auto_turns = ?, dev_repo = ?, dev_mode = ? WHERE id = ?`)
      .run(room.name, room.topic ?? null, room.mode, JSON.stringify(room.agentIds), room.maxAutoTurns, room.devRepo ?? null, room.devMode ? 1 : 0, room.id);
  }

  deleteRoom(id: string) {
    this.db.prepare(`DELETE FROM github_sync WHERE room_id = ?`).run(id);
    this.db.prepare(`DELETE FROM messages WHERE room_id = ?`).run(id);
    this.db.prepare(`DELETE FROM rooms WHERE id = ?`).run(id);
  }

  /* ---------- GitHub link ---------- */

  listLinkedRoomIds(): string[] {
    return (this.db.prepare(`SELECT id FROM rooms WHERE github_repo IS NOT NULL`).all() as Row[]).map((r) => String(r.id));
  }

  setGithubLink(roomId: string, link: { repo: string; issueNumber: number; url: string }, since: string) {
    this.db
      .prepare(
        `UPDATE rooms SET github_repo = ?, github_issue = ?, github_url = ?, github_since = ?,
           github_last_sync = NULL, github_error = NULL WHERE id = ?`,
      )
      .run(link.repo, link.issueNumber, link.url, since, roomId);
  }

  clearGithubLink(roomId: string) {
    this.db
      .prepare(
        `UPDATE rooms SET github_repo = NULL, github_issue = NULL, github_url = NULL, github_since = NULL,
           github_last_sync = NULL, github_error = NULL WHERE id = ?`,
      )
      .run(roomId);
    // 아직 못 올린 댓글은 버린다 (재연동 시 소급 게시 안 함)
    this.db.prepare(`DELETE FROM github_sync WHERE room_id = ? AND direction = 'out' AND status = 'pending'`).run(roomId);
  }

  setGithubError(roomId: string, error: string | null) {
    this.db.prepare(`UPDATE rooms SET github_error = ? WHERE id = ?`).run(error, roomId);
  }

  getGithubSince(roomId: string): string | undefined {
    const r = this.db.prepare(`SELECT github_since FROM rooms WHERE id = ?`).get(roomId) as Row | undefined;
    return r?.github_since != null ? String(r.github_since) : undefined;
  }

  setGithubSynced(roomId: string, lastSyncAt: number, since?: string) {
    if (since) this.db.prepare(`UPDATE rooms SET github_last_sync = ?, github_since = ? WHERE id = ?`).run(lastSyncAt, since, roomId);
    else this.db.prepare(`UPDATE rooms SET github_last_sync = ? WHERE id = ?`).run(lastSyncAt, roomId);
  }

  /** 미러링 대기열에 추가 (이미 있으면 무시). 추가됐으면 true */
  enqueueOutbound(roomId: string, messageId: string): boolean {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO github_sync (message_id, room_id, direction, status, updated_at) VALUES (?, ?, 'out', 'pending', ?)`,
      )
      .run(messageId, roomId, Date.now());
    return Number(r.changes) > 0;
  }

  nextPendingOutbound(roomId: string): { messageId: string; attempts: number } | undefined {
    const r = this.db
      .prepare(
        `SELECT message_id, attempts FROM github_sync WHERE room_id = ? AND direction = 'out' AND status = 'pending' ORDER BY seq LIMIT 1`,
      )
      .get(roomId) as Row | undefined;
    return r ? { messageId: String(r.message_id), attempts: Number(r.attempts) } : undefined;
  }

  hasPendingOutbound(roomId: string): boolean {
    return !!this.nextPendingOutbound(roomId);
  }

  markOutbound(messageId: string, status: 'posted' | 'failed', commentId?: number) {
    this.db
      .prepare(`UPDATE github_sync SET status = ?, comment_id = COALESCE(?, comment_id), updated_at = ? WHERE message_id = ?`)
      .run(status, commentId ?? null, Date.now(), messageId);
  }

  bumpOutboundAttempts(messageId: string) {
    this.db.prepare(`UPDATE github_sync SET attempts = attempts + 1, updated_at = ? WHERE message_id = ?`).run(Date.now(), messageId);
  }

  /** 이 댓글 id 를 이미 올렸거나 가져왔는지 */
  isCommentKnown(commentId: number): boolean {
    return !!this.db.prepare(`SELECT 1 FROM github_sync WHERE comment_id = ?`).get(commentId);
  }

  getOutbound(messageId: string): { roomId: string; status: string; commentId?: number } | undefined {
    const r = this.db.prepare(`SELECT * FROM github_sync WHERE message_id = ? AND direction = 'out'`).get(messageId) as Row | undefined;
    if (!r) return undefined;
    const o: { roomId: string; status: string; commentId?: number } = { roomId: String(r.room_id), status: String(r.status) };
    if (r.comment_id != null) o.commentId = Number(r.comment_id);
    return o;
  }

  /** 가져온 댓글 기록 (message_id 는 방 메시지 id, 무시한 댓글은 'ignored:<commentId>') */
  recordInbound(roomId: string, messageId: string, commentId: number, status: 'imported' | 'ignored' = 'imported') {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO github_sync (message_id, room_id, direction, status, comment_id, updated_at) VALUES (?, ?, 'in', ?, ?, ?)`,
      )
      .run(messageId, roomId, status, commentId, Date.now());
  }

  /* ---------- messages ---------- */

  listMessages(roomId: string): Message[] {
    return (this.db.prepare(`SELECT * FROM messages WHERE room_id = ? ORDER BY seq`).all(roomId) as Row[]).map(
      rowToMessage,
    );
  }

  /** 에이전트에게 넘길 대화 기록: 오류/스트리밍/빈 취소 메시지 제외, 최근 limit 개 (오래된 순) */
  historyMessages(roomId: string, limit: number): Message[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE room_id = ? AND status NOT IN ('error', 'streaming')
           AND NOT (status = 'cancelled' AND trim(content) = '')
         ORDER BY seq DESC LIMIT ?`,
      )
      .all(roomId, limit) as Row[];
    return rows.reverse().map(rowToMessage);
  }

  insertMessage(m: Message) {
    this.db
      .prepare(
        `INSERT INTO messages (id, room_id, author_type, author_id, content, status, error, mentions, created_at,
           author_name, source, external_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        m.id, m.roomId, m.authorType, m.authorId, m.content, m.status, m.error ?? null, JSON.stringify(m.mentions), m.createdAt,
        m.authorName ?? null, m.source ?? null, m.externalUrl ?? null,
      );
  }

  updateMessage(m: Message) {
    this.db
      .prepare(`UPDATE messages SET content = ?, status = ?, error = ?, mentions = ? WHERE id = ?`)
      .run(m.content, m.status, m.error ?? null, JSON.stringify(m.mentions), m.id);
  }

  getMessage(id: string): Message | undefined {
    const r = this.db.prepare(`SELECT * FROM messages WHERE id = ?`).get(id) as Row | undefined;
    return r ? rowToMessage(r) : undefined;
  }

  updateMessageContent(id: string, content: string) {
    this.db.prepare(`UPDATE messages SET content = ? WHERE id = ?`).run(content, id);
  }

  /* ---------- agent settings ---------- */

  getAgentOverrides(): Map<string, AgentOverride> {
    const out = new Map<string, AgentOverride>();
    for (const r of this.db.prepare(`SELECT * FROM agent_settings`).all() as Row[]) {
      const o: AgentOverride = {};
      if (r.name != null) o.name = String(r.name);
      if (r.enabled != null) o.enabled = Number(r.enabled) !== 0;
      if (r.model != null) o.model = String(r.model);
      if (r.effort != null) o.effort = String(r.effort);
      if (r.system_prompt != null) o.systemPrompt = String(r.system_prompt);
      if (r.color != null) o.color = String(r.color);
      out.set(String(r.id), o);
    }
    return out;
  }

  saveAgentOverride(id: string, o: AgentOverride) {
    this.db
      .prepare(
        `INSERT INTO agent_settings (id, name, enabled, model, system_prompt, color, effort) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, enabled = excluded.enabled, model = excluded.model,
           system_prompt = excluded.system_prompt, color = excluded.color, effort = excluded.effort`,
      )
      .run(
        id,
        o.name ?? null,
        o.enabled == null ? null : o.enabled ? 1 : 0,
        o.model ?? null,
        o.systemPrompt ?? null,
        o.color ?? null,
        o.effort ?? null,
      );
  }
}
