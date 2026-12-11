/**
 * GitHub 이슈 연동: 방 1개 <-> 공개 저장소 이슈 1개.
 *  - 바깥으로: 확정(done)된 사용자/에이전트 메시지를 댓글로 미러링 (방마다 순서대로, 1초 이상 간격, 재시도)
 *  - 안으로: 20초마다 새 댓글을 가져와(ETag 조건부 요청) 허용된 계정의 댓글만 방 메시지로 만든다
 * 모든 GitHub 오류는 여기서 흡수하고 RoomGithubLink.error 로만 드러낸다. 토큰은 절대 로그/응답에 넣지 않는다.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { GithubStatus, Message, Room, ServerEvent } from '../../shared/protocol';
import type { AgentRegistry } from './agents';
import type { Engine } from './engine';
import type { Store } from './store';
import { HttpError } from './routes';
import {
  attributeComment,
  buildIssueGuide,
  findMarker,
  formatOutboundComment,
  neutralizeMentions,
} from './github-text';
import { parseMentions } from './mentions';

const USER_AGENT = 'ai-agent-dashboard';
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const MIN_POST_INTERVAL_MS = 1000;
const MAX_POST_ATTEMPTS = 4;
const MAX_BACKOFF_MS = 60_000;
const REPO_DESCRIPTION = 'AI 에이전트 대시보드의 채팅방을 GitHub 이슈로 공유하기 위한 공개 저장소';
const REPO_README = `# ai-agent-rooms

로컬 AI 에이전트 대시보드의 채팅방을 공유하기 위한 공개 저장소입니다.

- 채팅방 하나가 이슈 하나와 연결됩니다.
- 대시보드의 대화는 이슈 댓글로 올라오고, 등록된 계정이 단 댓글은 채팅방으로 전달됩니다.
- 참여 방법은 각 이슈 본문의 안내를 따르세요.

이 저장소는 공개되어 있습니다. 개인정보나 비밀 정보를 올리지 마세요.
`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const debug = (...a: unknown[]) => {
  if (process.env.LOG_LEVEL === 'debug') console.log('[github]', ...a);
};

/* ---------------- 인증 + HTTP ---------------- */

export class GithubError extends Error {
  constructor(
    public status: number,
    message: string,
    public retryAfterMs?: number,
    public retriable = false,
  ) {
    super(message);
  }
}

interface GhResponse<T = any> {
  status: number;
  headers: Headers;
  data: T;
}

function resolveGhExe(): string | undefined {
  const fromEnv = process.env.GH_PATH;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  const names = process.platform === 'win32' ? ['gh.exe'] : ['gh'];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      const p = path.join(dir.replace(/^"|"$/g, ''), n);
      if (fs.existsSync(p)) return p;
    }
  }
  if (process.platform === 'win32') {
    for (const p of [
      path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'GitHub CLI', 'gh.exe'),
      path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'GitHub CLI', 'gh.exe'),
    ])
      if (fs.existsSync(p)) return p;
  } else {
    // systemd 서비스는 PATH 가 최소일 수 있다
    for (const p of ['/usr/bin/gh', '/usr/local/bin/gh', path.join(os.homedir(), '.local', 'bin', 'gh'), '/opt/homebrew/bin/gh'])
      if (fs.existsSync(p)) return p;
  }
  return undefined;
}

export class GithubClient {
  readonly base: string;
  private token?: string;
  private tokenFromGh = false;
  private tokenPromise?: Promise<string | undefined>;
  private loginCache?: { login: string; at: number };

  constructor() {
    this.base = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  }

  private async getToken(force = false): Promise<string | undefined> {
    if (force) {
      this.token = undefined;
      this.tokenPromise = undefined;
    }
    if (this.token) return this.token;
    const env = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    if (env) {
      this.tokenFromGh = false;
      return (this.token = env.trim());
    }
    this.tokenPromise ??= new Promise<string | undefined>((resolve) => {
      const exe = resolveGhExe();
      if (!exe) return resolve(undefined);
      execFile(exe, ['auth', 'token'], { timeout: 10_000, windowsHide: true }, (err, stdout) => {
        resolve(err ? undefined : String(stdout).trim() || undefined);
      });
    }).then((t) => {
      this.tokenPromise = undefined;
      if (t) {
        this.token = t;
        this.tokenFromGh = true;
      }
      return t;
    });
    return this.tokenPromise;
  }

  async request<T = any>(
    method: string,
    pathOrUrl: string,
    opts: { body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<GhResponse<T>> {
    const url = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : this.base + pathOrUrl;
    for (let attempt = 0; ; attempt++) {
      const token = await this.getToken(attempt > 0);
      if (!token)
        throw new GithubError(
          401,
          'GitHub 인증 정보가 없습니다. 터미널에서 `gh auth login`으로 로그인하거나 .env 에 GITHUB_TOKEN 을 넣어 주세요.',
        );
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': USER_AGENT,
        Authorization: `Bearer ${token}`,
        ...opts.headers,
      };
      let body: string | undefined;
      if (opts.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(opts.body);
      }
      let res: Response;
      try {
        res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(20_000) });
      } catch (e) {
        throw new GithubError(0, `GitHub 에 연결하지 못했습니다: ${e instanceof Error ? e.message : String(e)}`, undefined, true);
      }
      // gh 토큰이 바뀌었을 수 있으니 401 이면 1회 새로 받아 재시도
      if (res.status === 401 && attempt === 0 && this.tokenFromGh) {
        await res.arrayBuffer().catch(() => {});
        this.loginCache = undefined;
        continue;
      }
      let data: any = undefined;
      if (res.status !== 204 && res.status !== 304) {
        const text = await res.text().catch(() => '');
        try {
          data = text ? JSON.parse(text) : undefined;
        } catch {
          data = text;
        }
      }
      return { status: res.status, headers: res.headers, data };
    }
  }

  /** 인증된 계정 로그인 (10분 캐시). 실패 시 GithubError */
  async login(): Promise<string> {
    if (this.loginCache && Date.now() - this.loginCache.at < 10 * 60_000) return this.loginCache.login;
    const res = await this.request('GET', '/user');
    if (res.status !== 200 || !res.data?.login) {
      if (res.status === 401)
        throw new GithubError(401, 'GitHub 인증이 만료되었거나 잘못되었습니다. `gh auth login`으로 다시 로그인해 주세요.');
      throw apiError(res, 'GitHub 계정 정보를 가져오지 못했습니다');
    }
    this.loginCache = { login: String(res.data.login), at: Date.now() };
    return this.loginCache.login;
  }
}

function apiError(res: GhResponse, what: string): GithubError {
  const msg = typeof res.data === 'object' && res.data?.message ? String(res.data.message) : '';
  const { retriable, waitMs } = retryInfo(res);
  return new GithubError(res.status, `${what} (HTTP ${res.status}${msg ? `: ${msg}` : ''})`, waitMs, retriable);
}

function retryInfo(res: GhResponse): { retriable: boolean; waitMs?: number } {
  const s = res.status;
  const ra = Number(res.headers.get('retry-after'));
  const remaining = res.headers.get('x-ratelimit-remaining');
  const reset = Number(res.headers.get('x-ratelimit-reset'));
  const msg = typeof res.data === 'object' && res.data?.message ? String(res.data.message) : '';
  const rateLimited =
    s === 429 || (s === 403 && (!!res.headers.get('retry-after') || remaining === '0' || /rate limit/i.test(msg)));
  const retriable = rateLimited || s >= 500;
  let waitMs: number | undefined;
  if (Number.isFinite(ra) && ra > 0) waitMs = ra * 1000;
  else if (rateLimited && remaining === '0' && Number.isFinite(reset) && reset > 0) waitMs = reset * 1000 - Date.now();
  return { retriable, waitMs };
}

function nextLink(link: string | null): string | undefined {
  if (!link) return undefined;
  for (const part of link.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (m) return m[1];
  }
  return undefined;
}

/* ---------------- 동기화 ---------------- */

interface GhComment {
  id: number;
  body?: string;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
  user?: { login?: string } | null;
}

export class GithubSync {
  private pollers = new Map<string, NodeJS.Timeout>();
  private syncing = new Map<string, Promise<number>>();
  private etags = new Map<string, string>();
  private outboxActive = new Set<string>();
  private lastPostAt = new Map<string, number>();
  private errors = new Map<string, { post?: string; poll?: string }>();
  private linking = new Set<string>();
  private closed = false;
  private readonly pollMs = Number(process.env.GITHUB_POLL_MS) || 20_000;
  private readonly retryBaseMs = Number(process.env.GITHUB_RETRY_BASE_MS) || 2000;

  constructor(
    private store: Store,
    private agents: AgentRegistry,
    private engine: Engine,
    private emit: (ev: ServerEvent) => void,
    readonly client = new GithubClient(),
  ) {}

  /** 서버 시작 시: 연동된 방의 폴러 재개 + (재시작 전) 못 올린 댓글 이어서 게시 */
  start() {
    for (const roomId of this.store.listLinkedRoomIds()) {
      this.startPoller(roomId);
      // 먼저 한 번 동기화해서 (크래시로) 올렸지만 기록 못한 댓글을 마커로 맞춘 뒤 게시를 재개
      this.syncNow(roomId)
        .catch(() => 0)
        .finally(() => this.kickOutbox(roomId));
    }
  }

  shutdown() {
    this.closed = true;
    for (const t of this.pollers.values()) clearInterval(t);
    this.pollers.clear();
  }

  private envAllowed(): string[] {
    return (process.env.GITHUB_ALLOWED_LOGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  private allowedLogins(login?: string): string[] {
    const out: string[] = [];
    for (const l of [...(login ? [login] : []), ...this.envAllowed()])
      if (!out.some((x) => x.toLowerCase() === l.toLowerCase())) out.push(l);
    return out;
  }

  async status(): Promise<GithubStatus> {
    try {
      const login = await this.client.login();
      return {
        authenticated: true,
        login,
        defaultRepo: process.env.GITHUB_REPO || `${login}/ai-agent-rooms`,
        allowedLogins: this.allowedLogins(login),
      };
    } catch (e) {
      return {
        authenticated: false,
        allowedLogins: this.allowedLogins(),
        reason: e instanceof Error ? e.message : String(e),
      };
    }
  }

  /* ---------- link / unlink ---------- */

  async link(roomId: string, repoArg?: string): Promise<Room> {
    const room = this.store.getRoom(roomId);
    if (!room) throw new HttpError(404, `방을 찾을 수 없습니다: ${roomId}`);
    if (room.github) throw new HttpError(409, `이미 GitHub 이슈와 연동된 방입니다: ${room.github.url}`);
    if (this.linking.has(roomId)) throw new HttpError(409, '이 방의 GitHub 연동을 이미 진행 중입니다.');
    this.linking.add(roomId);
    try {
      let login: string;
      try {
        login = await this.client.login();
      } catch (e) {
        throw new HttpError(400, e instanceof Error ? e.message : String(e));
      }
      const repo = (repoArg ?? '').trim() || process.env.GITHUB_REPO || `${login}/ai-agent-rooms`;
      if (!REPO_RE.test(repo)) throw new HttpError(400, `저장소는 "owner/name" 형식이어야 합니다: ${repo}`);
      const [owner, name] = repo.split('/') as [string, string];

      let r = await this.client.request('GET', `/repos/${owner}/${name}`);
      let fullName = repo;
      if (r.status === 404) {
        if (owner.toLowerCase() !== login.toLowerCase())
          throw new HttpError(404, `저장소를 찾을 수 없습니다: ${repo} (자동 생성은 내 계정(${login}) 저장소만 가능합니다)`);
        fullName = await this.createRepo(name);
      } else if (r.status !== 200) {
        throw new HttpError(502, apiError(r, `저장소 정보를 가져오지 못했습니다: ${repo}`).message);
      } else {
        fullName = String(r.data.full_name ?? repo);
        if (r.data.has_issues === false) throw new HttpError(400, `저장소 ${fullName} 의 Issues 기능이 꺼져 있습니다.`);
      }

      const members = room.agentIds
        .filter((id) => this.agents.has(id))
        .map((id) => ({ id, name: this.agents.info(id)!.name, guest: this.agents.isGuest(id) }));
      const issueBody = buildIssueGuide(room.name, room.topic, members);
      let issue: GhResponse | undefined;
      for (let i = 0; i < 4; i++) {
        issue = await this.client.request('POST', `/repos/${fullName}/issues`, {
          body: { title: neutralizeMentions(room.name), body: issueBody },
        });
        // 갓 만든 저장소는 잠시 404/410 일 수 있음
        if (issue.status === 201 || ![404, 410, 500, 502, 503].includes(issue.status)) break;
        await sleep(1500);
      }
      if (!issue || issue.status !== 201)
        throw new HttpError(502, apiError(issue!, '이슈를 만들지 못했습니다').message);

      const cur = this.store.getRoom(roomId);
      if (!cur) throw new HttpError(404, `방을 찾을 수 없습니다: ${roomId}`);
      this.store.setGithubLink(
        roomId,
        { repo: fullName, issueNumber: Number(issue.data.number), url: String(issue.data.html_url) },
        String(issue.data.created_at ?? new Date().toISOString()),
      );
      this.errors.delete(roomId);
      const linked = this.store.getRoom(roomId)!;
      this.emit({ type: 'room.updated', room: linked });
      this.startPoller(roomId);
      return linked;
    } finally {
      this.linking.delete(roomId);
    }
  }

  private async createRepo(name: string): Promise<string> {
    const r = await this.client.request('POST', '/user/repos', {
      body: {
        name,
        description: REPO_DESCRIPTION,
        private: false,
        auto_init: true,
        has_issues: true,
        has_wiki: false,
        has_projects: false,
      },
    });
    if (r.status !== 201) throw new HttpError(502, apiError(r, `저장소를 만들지 못했습니다: ${name}`).message);
    const full = String(r.data.full_name);
    // README 를 안내문으로 교체 (실패해도 연동에는 지장 없음)
    try {
      const cur = await this.client.request('GET', `/repos/${full}/contents/README.md`);
      await this.client.request('PUT', `/repos/${full}/contents/README.md`, {
        body: {
          message: 'README 작성',
          content: Buffer.from(REPO_README, 'utf8').toString('base64'),
          ...(cur.status === 200 && cur.data?.sha ? { sha: cur.data.sha } : {}),
        },
      });
    } catch {
      /* ignore */
    }
    return full;
  }

  unlink(roomId: string): Room {
    const room = this.store.getRoom(roomId);
    if (!room) throw new HttpError(404, `방을 찾을 수 없습니다: ${roomId}`);
    this.stopPoller(roomId);
    if (!room.github) return room;
    this.store.clearGithubLink(roomId);
    this.errors.delete(roomId);
    const updated = this.store.getRoom(roomId)!;
    this.emit({ type: 'room.updated', room: updated });
    return updated;
  }

  /** 방 삭제 시 */
  removeRoom(roomId: string) {
    this.stopPoller(roomId);
    this.errors.delete(roomId);
    this.lastPostAt.delete(roomId);
  }

  private startPoller(roomId: string) {
    this.stopPoller(roomId);
    if (this.closed) return;
    const t = setInterval(() => {
      this.syncNow(roomId).catch(() => {});
    }, this.pollMs);
    t.unref?.();
    this.pollers.set(roomId, t);
  }

  private stopPoller(roomId: string) {
    const t = this.pollers.get(roomId);
    if (t) clearInterval(t);
    this.pollers.delete(roomId);
  }

  /* ---------- error state ---------- */

  private setError(roomId: string, kind: 'post' | 'poll', msg: string | null) {
    const e = { ...(this.errors.get(roomId) ?? {}) };
    if (msg) e[kind] = msg;
    else delete e[kind];
    this.errors.set(roomId, e);
    const combined = e.post ?? e.poll ?? null;
    const room = this.store.getRoom(roomId);
    if (!room?.github) return;
    if ((room.github.error ?? null) === combined) return;
    this.store.setGithubError(roomId, combined);
    if (combined) console.warn(`[github] room ${roomId}: ${combined}`);
    this.emit({ type: 'room.updated', room: this.store.getRoom(roomId)! });
  }

  /* ---------- outbound ---------- */

  /** 엔진/라우트가 내보내는 이벤트를 보고 미러링 대상 메시지를 대기열에 넣는다 */
  onEvent(ev: ServerEvent) {
    try {
      if (ev.type === 'room.deleted') return this.removeRoom(ev.roomId);
      let m: Message | undefined;
      if (ev.type === 'message.created' || ev.type === 'message.updated') m = ev.message;
      if (!m || m.status !== 'done' || m.source === 'github') return;
      if (m.authorType !== 'user' && m.authorType !== 'agent') return;
      const room = this.store.getRoom(m.roomId);
      if (!room?.github) return;
      if (this.store.enqueueOutbound(m.roomId, m.id)) this.kickOutbox(m.roomId);
    } catch (e) {
      console.error('[github] onEvent 실패:', e);
    }
  }

  private kickOutbox(roomId: string) {
    if (this.outboxActive.has(roomId) || this.closed) return;
    this.outboxActive.add(roomId);
    this.runOutbox(roomId)
      .catch((e) => console.error('[github] outbox 오류:', e))
      .finally(() => this.outboxActive.delete(roomId));
  }

  private async runOutbox(roomId: string) {
    for (;;) {
      if (this.closed) return;
      const room = this.store.getRoom(roomId);
      if (!room?.github) return;
      const item = this.store.nextPendingOutbound(roomId);
      if (!item) return;
      const msg = this.store.getMessage(item.messageId);
      if (!msg || msg.status !== 'done') {
        this.store.markOutbound(item.messageId, 'failed');
        continue;
      }
      const wait = (this.lastPostAt.get(roomId) ?? 0) + MIN_POST_INTERVAL_MS - Date.now();
      if (wait > 0) await sleep(wait);
      try {
        const commentId = await this.postWithRetry(room, msg);
        if (commentId === undefined) return; // 연동 해제됨
        this.store.markOutbound(msg.id, 'posted', commentId);
        this.setError(roomId, 'post', null);
      } catch (e) {
        this.store.markOutbound(msg.id, 'failed');
        this.setError(roomId, 'post', `댓글을 올리지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        this.lastPostAt.set(roomId, Date.now());
      }
    }
  }

  private authorLabel(m: Message): string {
    if (m.authorType === 'user') return '사용자';
    if (m.authorType === 'agent') return this.agents.info(m.authorId)?.name ?? m.authorName ?? m.authorId;
    return m.authorName ?? m.authorId;
  }

  private async postWithRetry(room: Room, msg: Message): Promise<number | undefined> {
    const body = formatOutboundComment(this.authorLabel(msg), msg.content, msg.id);
    let last: GithubError | undefined;
    for (let attempt = 0; attempt < MAX_POST_ATTEMPTS; attempt++) {
      const cur = this.store.getRoom(room.id);
      if (!cur?.github || this.closed) return undefined;
      this.store.bumpOutboundAttempts(msg.id);
      try {
        const res = await this.client.request('POST', `/repos/${cur.github.repo}/issues/${cur.github.issueNumber}/comments`, {
          body: { body },
        });
        if (res.status === 201 && res.data?.id != null) return Number(res.data.id);
        last = apiError(res, '댓글 작성 실패');
      } catch (e) {
        last = e instanceof GithubError ? e : new GithubError(0, String(e), undefined, true);
      }
      if (!last.retriable || attempt === MAX_POST_ATTEMPTS - 1) break;
      const wait = Math.min(MAX_BACKOFF_MS, Math.max(last.retryAfterMs ?? 0, this.retryBaseMs * 2 ** attempt));
      debug(`retry in ${wait}ms: ${last.message}`);
      await sleep(wait);
    }
    throw last ?? new GithubError(0, '알 수 없는 오류');
  }

  /* ---------- inbound ---------- */

  /** 지금 새 댓글 가져오기. 가져온(방에 추가된) 메시지 수 */
  syncNow(roomId: string): Promise<number> {
    const running = this.syncing.get(roomId);
    if (running) return running;
    const p = this.doSync(roomId)
      .catch((e) => {
        this.setError(roomId, 'poll', `댓글을 가져오지 못했습니다: ${e instanceof Error ? e.message : String(e)}`);
        return 0;
      })
      .finally(() => this.syncing.delete(roomId));
    this.syncing.set(roomId, p);
    return p;
  }

  private async doSync(roomId: string): Promise<number> {
    const room = this.store.getRoom(roomId);
    if (!room?.github) return 0;
    const { repo, issueNumber } = room.github;
    const login = await this.client.login();
    const allowed = new Set(this.allowedLogins(login).map((l) => l.toLowerCase()));
    const since = this.store.getGithubSince(roomId);
    const firstUrl =
      `${this.client.base}/repos/${repo}/issues/${issueNumber}/comments?per_page=100` +
      (since ? `&since=${encodeURIComponent(since)}` : '');

    const comments: GhComment[] = [];
    let url: string | undefined = firstUrl;
    let first = true;
    while (url) {
      const etag = first ? this.etags.get(firstUrl) : undefined;
      const res: GhResponse = await this.client.request('GET', url, etag ? { headers: { 'If-None-Match': etag } } : {});
      if (first && res.status === 304) {
        this.store.setGithubSynced(roomId, Date.now());
        this.setError(roomId, 'poll', null);
        return 0;
      }
      if (res.status !== 200 || !Array.isArray(res.data)) throw apiError(res, '댓글 목록 요청 실패');
      if (first) {
        const e = res.headers.get('etag');
        if (e) this.etags.set(firstUrl, e);
      }
      comments.push(...(res.data as GhComment[]));
      url = nextLink(res.headers.get('link'));
      first = false;
    }
    comments.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || a.id - b.id);

    let maxUpdated = since ?? '';
    let imported = 0;
    let ignored = 0;
    for (const c of comments) {
      if (c.updated_at && c.updated_at > maxUpdated) maxUpdated = c.updated_at;
      if (typeof c.id !== 'number' || this.store.isCommentKnown(c.id)) continue; // 이미 처리 (수정된 댓글 포함)
      const body = String(c.body ?? '');
      const ownId = findMarker(body);
      if (ownId) {
        // 우리가 올린 댓글: 기록이 비어 있으면(게시 직후 크래시 등) 여기서 맞춘다
        const out = this.store.getOutbound(ownId);
        if (out && out.commentId === undefined) this.store.markOutbound(ownId, 'posted', c.id);
        else if (!out) this.store.recordInbound(roomId, `own:${c.id}`, c.id, 'ignored');
        continue;
      }
      const author = c.user?.login ?? '';
      if (!author || !allowed.has(author.toLowerCase())) {
        ignored++;
        this.store.recordInbound(roomId, `ignored:${c.id}`, c.id, 'ignored');
        continue;
      }
      const cur = this.store.getRoom(roomId);
      if (!cur?.github) break; // 도중에 연동 해제
      if (this.importComment(cur, c, author, login)) imported++;
    }
    if (ignored) debug(`room ${roomId}: 허용되지 않은 계정의 댓글 ${ignored}개 무시`);
    this.store.setGithubSynced(roomId, Date.now(), maxUpdated || undefined);
    this.setError(roomId, 'poll', null);
    return imported;
  }

  private importComment(room: Room, c: GhComment, author: string, selfLogin: string): boolean {
    const members = this.engine.members(room);
    const guestMembers = members.filter((m) => this.agents.isGuest(m.id));
    const att = attributeComment(String(c.body ?? ''), author, selfLogin, guestMembers, members);
    if (!att) {
      this.store.recordInbound(room.id, `empty:${c.id}`, c.id, 'ignored');
      return false;
    }
    const created = Date.parse(String(c.created_at));
    const msg: Message = {
      id: randomUUID(),
      roomId: room.id,
      authorType: att.authorType,
      authorId: att.authorId,
      source: 'github',
      content: att.content,
      status: 'done',
      mentions: parseMentions(att.content, members).filter((id) => id !== att.authorId),
      createdAt: Number.isFinite(created) ? created : Date.now(),
    };
    if (att.authorName) msg.authorName = att.authorName;
    if (c.html_url) msg.externalUrl = c.html_url;
    this.store.insertMessage(msg);
    this.store.recordInbound(room.id, msg.id, c.id);
    this.emit({ type: 'message.created', message: msg });
    try {
      this.engine.onExternalMessage(room, msg);
    } catch (e) {
      console.error('[github] 라우팅 실패:', e);
    }
    return true;
  }
}
