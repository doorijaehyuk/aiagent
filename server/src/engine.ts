/**
 * 대화 엔진: 방마다 하나의 실행(run)과 대기열.
 *
 * 개념
 *  - run: 사용자 메시지(또는 continue) 하나로 시작되는 에이전트 발언의 연쇄. 방당 최대 1개.
 *  - gen: 방의 세대 번호. 중단/새 run 시작 때마다 증가하고, 이전 세대의 루프는 await 뒤에
 *         gen 이 바뀐 것을 보고 아무것도 건드리지 않고 빠져나간다.
 *  - turn: 에이전트 1명의 발언 1회. "[PASS]" 판정을 위해 앞부분을 버퍼링하고,
 *          패스가 아님이 확실해질 때 처음으로 Message 를 만든다(패스는 메시지를 만들지 않음).
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Message, Room, RoomRunState, ServerEvent } from '../../shared/protocol';
import type { AgentRequest, TranscriptEntry } from './adapters/types';
import type { AgentRegistry } from './agents';
import type { Store } from './store';
import { parseMentions, type MentionCandidate } from './mentions';
import { Workspaces } from './workspace';

/** 턴당 제한 시간 (기본 20분: 파일 수정·빌드·테스트까지 하는 개발 턴을 감안. env TURN_TIMEOUT_MS 로 변경) */
const TURN_TIMEOUT_MS = Number(process.env.TURN_TIMEOUT_MS) || 20 * 60_000;
const DELTA_INTERVAL_MS = 40;
const PERSIST_INTERVAL_MS = 500;
const HISTORY_LIMIT = 60;
const PASS = '[PASS]';
const USER_NAME = '사용자';
const SYSTEM_NAME = '시스템';

interface Turn {
  roomId: string;
  agentId: string;
  message?: Message;
  /** 어댑터에게서 받은 전체 텍스트 */
  buf: string;
  /** 아직 delta 로 내보내지 않은 텍스트 */
  pending: string;
  lastFlush: number;
  lastPersist: number;
  timer?: NodeJS.Timeout;
  finalized: boolean;
  timedOut: boolean;
}

interface Runtime {
  gen: number;
  running: boolean;
  activeAgentId?: string;
  /** 명시적 대기열 (멘션으로 지목된 순서) */
  queue: string[];
  turnsUsed: number;
  /** 자동 모드 라운드로빈 커서: 마지막으로 발언한 에이전트의 room.agentIds 인덱스 (-1 = 처음) */
  rrIndex: number;
  /** 자동 모드: 연속 패스 수 */
  passStreak: number;
  /** 이번 run 에서 이미 "건너뜀" 안내를 올린 에이전트 */
  notified: Set<string>;
  abort?: AbortController;
  turn?: Turn;
}

type TurnResult = { kind: 'spoke' | 'pass' | 'error' | 'cancelled'; mentions: string[] };

class AbortedError extends Error {}

function errText(e: unknown): string {
  if (e instanceof Error) return e.message || e.name || '알 수 없는 오류';
  const s = String(e ?? '');
  return s || '알 수 없는 오류';
}

export class Engine {
  private rooms = new Map<string, Runtime>();

  constructor(
    private store: Store,
    private agents: AgentRegistry,
    private emit: (ev: ServerEvent) => void,
    private workdirsRoot: string,
  ) {
    this.workspaces = new Workspaces(workdirsRoot);
  }

  private workspaces: Workspaces;

  /* ---------------- public API ---------------- */

  state(roomId: string): RoomRunState {
    const rt = this.rooms.get(roomId);
    const room = this.store.getRoom(roomId);
    const s: RoomRunState = {
      roomId,
      running: rt?.running ?? false,
      queue: rt && rt.running && room ? this.previewQueue(room, rt) : [],
      turnsUsed: rt?.turnsUsed ?? 0,
      maxTurns: room?.maxAutoTurns ?? 0,
    };
    if (rt?.running && rt.activeAgentId) s.activeAgentId = rt.activeAgentId;
    return s;
  }

  /** 사용자 메시지 저장 + 진행 중인 run 중단 + 새 run 시작 */
  postUserMessage(room: Room, content: string): Message {
    const rt = this.rt(room.id);
    const wasActive = rt.running || !!rt.turn;
    this.interrupt(room.id);

    const msg: Message = {
      id: randomUUID(),
      roomId: room.id,
      authorType: 'user',
      authorId: 'user',
      content,
      status: 'done',
      mentions: parseMentions(content, this.members(room)),
      createdAt: Date.now(),
    };
    this.store.insertMessage(msg);
    this.emit({ type: 'message.created', message: msg });
    this.routeMessage(room, msg, wasActive);
    return msg;
  }

  /**
   * 외부(GitHub 댓글)에서 들어와 이미 저장·브로드캐스트된 메시지를 라우팅한다.
   * 사용자 메시지와 달리 진행 중인 run 을 중단하지 않는다:
   *  - 수동 모드: 멘션된 호출 가능 에이전트를 현재 대기열 뒤에 추가
   *  - 자동 모드: 라운드로빈을 그대로 진행
   */
  onExternalMessage(room: Room, msg: Message) {
    const rt = this.rt(room.id);
    if (rt.running) {
      if (room.mode !== 'auto') {
        let changed = false;
        for (const id of this.callableTargets(room, msg.mentions, rt.notified)) {
          if (!rt.queue.includes(id) && rt.activeAgentId !== id) {
            rt.queue.push(id);
            changed = true;
          }
        }
        if (changed) this.broadcastState(room.id);
      }
      return;
    }
    this.routeMessage(room, msg, false);
  }

  /** 사용자/외부 메시지 1개로 새 run 을 시작할지 결정 */
  private routeMessage(room: Room, msg: Message, wasActive: boolean) {
    const notified = new Set<string>();
    const targets = this.callableTargets(room, msg.mentions, notified);
    // 등록이 사라진 에이전트(예전에 있던 어댑터)가 방에 남아 있어도 없는 것으로 친다
    const callableMembers = room.agentIds.filter((id) => this.agents.has(id) && !this.agents.isGuest(id));
    let initial: string[] | null = null;
    if (room.mode === 'auto') {
      if (callableMembers.length > 0) initial = targets;
    } else if (targets.length > 0) {
      initial = targets;
    } else if (msg.mentions.length === 0 && callableMembers.length === 1) {
      initial = [callableMembers[0]!];
    }
    if (initial) this.startRun(room.id, initial, true, notified);
    else if (wasActive) this.broadcastState(room.id);
  }

  /**
   * 멘션 목록에서 턴을 줄 수 있는(게스트가 아닌) 방 멤버만 남긴다.
   * 게스트는 조용히 빠지되, 방이 GitHub 미연동이면 게스트마다 1회 안내를 올린다.
   */
  private callableTargets(room: Room, ids: string[], notified: Set<string>): string[] {
    const out: string[] = [];
    for (const id of ids) {
      if (!room.agentIds.includes(id)) continue;
      if (!this.agents.has(id)) {
        // 방에는 남아 있지만 더 이상 등록되지 않은 에이전트를 직접 부른 경우에만 알린다
        const key = `gone:${id}`;
        if (!notified.has(key)) {
          notified.add(key);
          this.postSystem(room.id, `'${id}' 에이전트는 더 이상 등록되어 있지 않아 응답할 수 없습니다. 방 설정에서 참여 AI를 바꿔 주세요.`);
        }
        continue;
      }
      if (this.agents.isGuest(id)) {
        const key = `guest:${id}`;
        if (!room.github && !notified.has(key)) {
          notified.add(key);
          const name = this.agents.info(id)?.name ?? id;
          this.postSystem(
            room.id,
            `${name}은(는) GitHub 이슈 댓글로 참여하는 게스트라서, 이 방의 GitHub 연동을 켜야 대화를 보고 답할 수 있습니다.`,
          );
        }
        continue;
      }
      if (!out.includes(id)) out.push(id);
    }
    return out;
  }

  stop(roomId: string): RoomRunState {
    this.interrupt(roomId);
    this.broadcastState(roomId);
    return this.state(roomId);
  }

  continue(roomId: string): RoomRunState {
    const room = this.store.getRoom(roomId);
    if (!room) return this.state(roomId);
    const rt = this.rt(roomId);
    if (rt.running) {
      rt.turnsUsed = 0;
      rt.passStreak = 0;
      this.broadcastState(roomId);
      return this.state(roomId);
    }
    if (room.mode === 'auto') {
      if (room.agentIds.length > 0) this.startRun(roomId, rt.queue, false);
    } else if (rt.queue.length > 0) {
      // 수동 모드: 턴 상한으로 멈춘 연쇄 멘션 대기열이 남아 있으면 이어서 처리
      this.startRun(roomId, rt.queue, false);
    }
    return this.state(roomId);
  }

  /** 방 설정이 바뀌었을 때 (maxTurns 등 상태 갱신) */
  roomUpdated(roomId: string) {
    if (this.rooms.has(roomId)) this.broadcastState(roomId);
  }

  /** 방 삭제 전에 호출: run 중단 + 런타임 제거 */
  removeRoom(roomId: string) {
    this.interrupt(roomId);
    this.rooms.delete(roomId);
  }

  shutdown() {
    for (const id of [...this.rooms.keys()]) this.interrupt(id);
  }

  /* ---------------- run control ---------------- */

  private rt(roomId: string): Runtime {
    let rt = this.rooms.get(roomId);
    if (!rt) {
      rt = { gen: 0, running: false, queue: [], turnsUsed: 0, rrIndex: -1, passStreak: 0, notified: new Set() };
      this.rooms.set(roomId, rt);
    }
    return rt;
  }

  /** 진행 중인 발언을 cancelled 로 확정(부분 내용 유지)하고 대기열을 비운다. 상태 브로드캐스트는 호출자 몫. */
  private interrupt(roomId: string) {
    const rt = this.rooms.get(roomId);
    if (!rt) return;
    rt.gen++;
    const turn = rt.turn;
    rt.turn = undefined;
    if (turn && !turn.finalized) this.finishTurn(turn, 'cancelled');
    const ac = rt.abort;
    rt.abort = undefined;
    if (ac && !ac.signal.aborted) ac.abort(new AbortedError('cancelled'));
    rt.queue = [];
    rt.running = false;
    rt.activeAgentId = undefined;
    rt.passStreak = 0;
  }

  private startRun(roomId: string, queue: string[], resetRoundRobin: boolean, notified?: Set<string>) {
    const rt = this.rt(roomId);
    rt.gen++;
    const gen = rt.gen;
    rt.running = true;
    rt.activeAgentId = undefined;
    rt.queue = [...queue];
    rt.turnsUsed = 0;
    rt.passStreak = 0;
    rt.notified = notified ?? new Set();
    if (resetRoundRobin) rt.rrIndex = -1;
    this.broadcastState(roomId);
    this.loop(roomId, gen).catch((e) => {
      console.error(`[engine] run loop crashed (room ${roomId}):`, e);
      if (rt.gen === gen) {
        rt.running = false;
        rt.activeAgentId = undefined;
        this.broadcastState(roomId);
      }
    });
  }

  private async loop(roomId: string, gen: number) {
    const rt = this.rt(roomId);
    for (;;) {
      if (rt.gen !== gen) return;
      const room = this.store.getRoom(roomId);
      if (!room) return;
      if (rt.turnsUsed >= room.maxAutoTurns) break;

      const agentId = await this.pickNext(room, rt, gen);
      if (rt.gen !== gen) return;
      if (!agentId) break;

      const res = await this.runTurn(room, rt, gen, agentId);
      if (rt.gen !== gen) return;

      // 발언 뒤 방 설정을 다시 읽는다 (도중에 바뀌었을 수 있음)
      const cur = this.store.getRoom(roomId);
      if (!cur) return;
      const mentioned = this.callableTargets(
        cur,
        res.mentions.filter((id) => id !== agentId),
        rt.notified,
      );

      if (cur.mode === 'auto') {
        const idx = cur.agentIds.indexOf(agentId);
        if (idx >= 0) rt.rrIndex = idx;
        if (res.kind === 'spoke') rt.passStreak = 0;
        else rt.passStreak++;
        if (mentioned.length) {
          // 지목된 에이전트가 바로 다음 차례
          rt.queue = [...mentioned, ...rt.queue.filter((id) => !mentioned.includes(id))];
        }
        const eligible = cur.agentIds.filter((id) => this.isEligibleNow(id)).length;
        if (rt.queue.length === 0 && rt.passStreak >= Math.max(1, eligible)) break;
      } else {
        for (const id of mentioned) if (!rt.queue.includes(id)) rt.queue.push(id);
      }
    }
    if (rt.gen !== gen) return;
    rt.running = false;
    rt.activeAgentId = undefined;
    this.broadcastState(roomId);
  }

  /** 다음 발언자 선택. 자격 없는 에이전트는 (run 당 1회) 시스템 안내 후 건너뛴다. */
  private async pickNext(room: Room, rt: Runtime, gen: number): Promise<string | undefined> {
    while (rt.queue.length > 0) {
      const id = rt.queue.shift()!;
      if (!room.agentIds.includes(id) || this.agents.isGuest(id)) continue;
      if (await this.checkEligible(room, rt, gen, id)) return id;
      if (rt.gen !== gen) return undefined;
    }
    if (room.mode !== 'auto') return undefined;
    const n = room.agentIds.length;
    for (let k = 1; k <= n; k++) {
      const id = room.agentIds[(((rt.rrIndex + k) % n) + n) % n]!;
      if (!this.agents.has(id) || this.agents.isGuest(id)) continue; // 게스트와 등록이 사라진 에이전트는 라운드로빈에서 조용히 제외
      if (await this.checkEligible(room, rt, gen, id)) return id;
      if (rt.gen !== gen) return undefined;
    }
    return undefined;
  }

  private isEligibleNow(id: string): boolean {
    const info = this.agents.info(id);
    return !!info && info.kind !== 'guest' && info.enabled && info.available;
  }

  private async checkEligible(room: Room, rt: Runtime, gen: number, id: string): Promise<boolean> {
    if (this.agents.has(id)) await this.agents.ensureChecked(id);
    if (rt.gen !== gen) return false;
    const info = this.agents.info(id);
    let reason: string | undefined;
    if (!info) reason = `'${id}' 에이전트가 등록되어 있지 않아 응답할 수 없습니다.`;
    else if (!info.enabled) reason = `${info.name}은(는) 꺼져 있어 응답하지 않습니다.`;
    else if (!info.available && info.setup && !info.setup.installed)
      reason = info.setup.canInstall
        ? `${info.name}이(가) 이 컴퓨터에 설치되어 있지 않아 건너뜁니다. 에이전트 목록에서 '설치' 버튼을 눌러 설치해 주세요.`
        : `${info.name}이(가) 이 컴퓨터에 설치되어 있지 않아 건너뜁니다.${info.setup.installCommand ? ` 터미널에서 \`${info.setup.installCommand}\` 로 설치해 주세요.` : ''}`;
    else if (!info.available && info.setup?.auth === 'needed')
      reason = info.setup.canLogin
        ? `${info.name}에 로그인되어 있지 않아 건너뜁니다. 에이전트 목록에서 '로그인' 버튼을 눌러 로그인해 주세요.`
        : `${info.name}에 로그인되어 있지 않아 건너뜁니다.${info.setup.loginCommand ? ` 터미널에서 \`${info.setup.loginCommand}\` 로 로그인해 주세요.` : ''}`;
    else if (!info.available)
      reason = `${info.name}을(를) 지금 사용할 수 없어 건너뜁니다${info.unavailableReason ? `: ${info.unavailableReason}` : '.'}`;
    if (!reason) return true;
    if (!rt.notified.has(id)) {
      rt.notified.add(id);
      this.postSystem(room.id, reason);
    }
    return false;
  }

  /* ---------------- one turn ---------------- */

  private async runTurn(room: Room, rt: Runtime, gen: number, agentId: string): Promise<TurnResult> {
    const adapter = this.agents.adapter(agentId)!;
    const info = this.agents.info(agentId)!;
    if (adapter.kind === 'guest') return { kind: 'pass', mentions: [] }; // 방어: 게스트는 절대 호출하지 않음

    rt.turnsUsed++;
    rt.activeAgentId = agentId;
    this.broadcastState(room.id);

    const workspaces = this.workspaces;
    // 개발 저장소는 개발 모드에서만 쓴다
    const repo = room.devMode ? room.devRepo : undefined;
    const workdir = workspaces.dirFor(room.id, repo);

    const ac = new AbortController();
    rt.abort = ac;
    const turn: Turn = {
      roomId: room.id,
      agentId,
      buf: '',
      pending: '',
      lastFlush: 0,
      lastPersist: 0,
      finalized: false,
      timedOut: false,
    };
    rt.turn = turn;

    const members = room.agentIds.filter((id) => this.agents.has(id));
    const req: AgentRequest = {
      roomId: room.id,
      roomName: room.name,
      self: { id: agentId, name: info.name },
      others: members.filter((id) => id !== agentId).map((id) => ({ id, name: this.agents.info(id)!.name })),
      history: this.buildHistory(room.id),
      signal: ac.signal,
      workdir,
    };
    if (room.topic) req.topic = room.topic;
    if (info.systemPrompt) req.systemPrompt = info.systemPrompt;
    if (info.model) req.model = info.model;
    if (info.effort) req.effort = info.effort;
    if (room.devMode) req.dev = true;

    const timer = setTimeout(() => {
      turn.timedOut = true;
      ac.abort(new AbortedError('timeout'));
    }, TURN_TIMEOUT_MS);

    // abort 되면 어댑터가 협조하지 않아도 즉시 빠져나오도록 race
    const abortP = new Promise<never>((_, reject) => {
      const onAbort = () => reject(new AbortedError('aborted'));
      if (ac.signal.aborted) onAbort();
      else ac.signal.addEventListener('abort', onAbort, { once: true });
    });
    abortP.catch(() => {});

    let failure: unknown;
    let failed = false;
    let it: AsyncIterator<unknown> | undefined;
    try {
      // 작업 폴더 준비: 개발 저장소가 지정돼 있고 아직 없으면 먼저 받는다(실패하면 이 턴은 오류로 끝난다)
      if (workspaces.needsClone(room.id, repo)) this.postSystem(room.id, `개발 저장소 ${repo} 를 받는 중입니다…`);
      const ws = await Promise.race([workspaces.prepare(room.id, repo), abortP]);
      req.workdir = ws.dir;
      if (ws.repo) req.devRepo = ws.repo;
      it = adapter.send(req)[Symbol.asyncIterator]();
      for (;;) {
        const nextP = it.next();
        nextP.catch(() => {});
        const r = (await Promise.race([nextP, abortP])) as IteratorResult<{ type?: string; delta?: unknown }>;
        if (r.done) break;
        if (turn.finalized) break;
        const c = r.value;
        if (c && c.type === 'text' && typeof c.delta === 'string' && c.delta) this.onText(turn, c.delta);
      }
    } catch (e) {
      failed = true;
      failure = e;
      if (it && typeof it.return === 'function') {
        try {
          Promise.resolve(it.return()).catch(() => {});
        } catch {
          /* ignore */
        }
      }
    } finally {
      clearTimeout(timer);
      if (rt.abort === ac) rt.abort = undefined;
    }

    if (rt.turn === turn) rt.turn = undefined;
    if (turn.finalized || rt.gen !== gen) {
      if (!turn.finalized) this.finishTurn(turn, 'cancelled');
      return { kind: 'cancelled', mentions: [] };
    }

    if (turn.timedOut) {
      this.finishTurn(turn, 'error', `응답 시간이 ${TURN_TIMEOUT_MS % 60_000 === 0 ? `${TURN_TIMEOUT_MS / 60_000}분을` : `${Math.round(TURN_TIMEOUT_MS / 1000)}초를`} 넘어 중단했습니다.`);
      return { kind: 'error', mentions: [] };
    }
    if (failed) {
      this.finishTurn(turn, 'error', errText(failure));
      return { kind: 'error', mentions: [] };
    }
    const t = turn.buf.trim();
    if (!turn.message && (t === '' || t === PASS)) {
      this.clearTurnTimer(turn);
      turn.finalized = true;
      return { kind: 'pass', mentions: [] };
    }
    const msg = this.finishTurn(turn, 'done');
    return { kind: 'spoke', mentions: msg?.mentions ?? [] };
  }

  private onText(turn: Turn, delta: string) {
    turn.buf += delta;
    if (!turn.message) {
      const t = turn.buf.trim();
      if (t === '' || PASS.startsWith(t)) return; // 아직 패스일 수 있음
      this.createAgentMessage(turn);
      turn.pending = turn.buf.trimStart();
    } else {
      turn.pending += delta;
    }
    this.scheduleFlush(turn);
  }

  private createAgentMessage(turn: Turn): Message {
    const msg: Message = {
      id: randomUUID(),
      roomId: turn.roomId,
      authorType: 'agent',
      authorId: turn.agentId,
      content: '',
      status: 'streaming',
      mentions: [],
      createdAt: Date.now(),
    };
    turn.message = msg;
    this.store.insertMessage(msg);
    this.emit({ type: 'message.created', message: { ...msg } });
    return msg;
  }

  private scheduleFlush(turn: Turn) {
    if (turn.timer || turn.finalized) return;
    const wait = turn.lastFlush + DELTA_INTERVAL_MS - Date.now();
    if (wait <= 0) this.flush(turn);
    else
      turn.timer = setTimeout(() => {
        turn.timer = undefined;
        if (!turn.finalized) this.flush(turn);
      }, wait);
  }

  private clearTurnTimer(turn: Turn) {
    if (turn.timer) clearTimeout(turn.timer);
    turn.timer = undefined;
  }

  private flush(turn: Turn) {
    const msg = turn.message;
    if (!msg || !turn.pending) return;
    const delta = turn.pending;
    turn.pending = '';
    msg.content += delta;
    const now = Date.now();
    turn.lastFlush = now;
    this.emit({ type: 'message.delta', roomId: msg.roomId, messageId: msg.id, delta });
    if (now - turn.lastPersist >= PERSIST_INTERVAL_MS) {
      turn.lastPersist = now;
      try {
        this.store.updateMessageContent(msg.id, msg.content);
      } catch {
        /* 방이 삭제됐을 수 있음 */
      }
    }
  }

  /** 발언 확정. cancelled 인데 아직 메시지가 없으면 아무것도 남기지 않는다. */
  private finishTurn(turn: Turn, status: 'done' | 'error' | 'cancelled', error?: string): Message | undefined {
    if (turn.finalized) return turn.message;
    this.clearTurnTimer(turn);
    if (!turn.message) {
      if (status === 'cancelled') {
        turn.finalized = true;
        return undefined;
      }
      this.createAgentMessage(turn);
      turn.pending = turn.buf.trimStart();
    }
    this.flush(turn);
    turn.finalized = true;
    const msg = turn.message!;
    msg.content = turn.buf.trim();
    msg.status = status;
    if (error) msg.error = error;
    if (status === 'done') {
      const room = this.store.getRoom(turn.roomId);
      msg.mentions = room ? parseMentions(msg.content, this.members(room)).filter((id) => id !== turn.agentId) : [];
    }
    try {
      this.store.updateMessage(msg);
    } catch {
      /* ignore */
    }
    this.emit({ type: 'message.updated', message: { ...msg } });
    return msg;
  }

  /* ---------------- helpers ---------------- */

  /** 멘션 파싱용 방 멤버 목록 (별칭 포함) */
  members(room: Room): MentionCandidate[] {
    return room.agentIds.map((id) => ({
      id,
      name: this.agents.info(id)?.name ?? id,
      aliases: this.agents.aliases(id),
      gone: !this.agents.has(id),
    }));
  }

  private buildHistory(roomId: string): TranscriptEntry[] {
    return this.store.historyMessages(roomId, HISTORY_LIMIT).map((m) => ({
      authorType: m.authorType,
      authorId: m.authorId,
      authorName:
        m.authorType === 'user'
          ? USER_NAME
          : m.authorType === 'system'
            ? SYSTEM_NAME
            : m.authorType === 'guest'
              ? (m.authorName ?? m.authorId.replace(/^guest:/, ''))
              : (this.agents.info(m.authorId)?.name ?? m.authorName ?? m.authorId),
      content: m.content,
      createdAt: m.createdAt,
    }));
  }

  private postSystem(roomId: string, content: string) {
    const msg: Message = {
      id: randomUUID(),
      roomId,
      authorType: 'system',
      authorId: 'system',
      content,
      status: 'done',
      mentions: [],
      createdAt: Date.now(),
    };
    try {
      this.store.insertMessage(msg);
    } catch {
      return;
    }
    this.emit({ type: 'message.created', message: msg });
  }

  private previewQueue(room: Room, rt: Runtime): string[] {
    const q = rt.queue.filter((id) => room.agentIds.includes(id));
    if (room.mode === 'auto' && q.length === 0 && room.agentIds.length > 0) {
      const n = room.agentIds.length;
      const last = q.length ? q[q.length - 1]! : rt.activeAgentId;
      const base = last ? room.agentIds.indexOf(last) : rt.rrIndex;
      for (let k = 1; k <= n; k++) {
        const id = room.agentIds[(((base + k) % n) + n) % n]!;
        if (this.isEligibleNow(id)) {
          if (id !== rt.activeAgentId || n === 1) q.push(id);
          break;
        }
      }
    }
    return q;
  }

  private broadcastState(roomId: string) {
    this.emit({ type: 'room.state', state: this.state(roomId) });
  }
}
