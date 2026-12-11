/**
 * REST 라우트 (/api/*). 계약: shared/protocol.ts
 */
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type {
  CreateRoomBody,
  Room,
  RoomMode,
  SendMessageBody,
  SetupLaunchResult,
  UpdateAgentBody,
  UpdateRoomBody,
} from '../../shared/protocol';
import type { AgentRegistry } from './agents';
import type { Engine } from './engine';
import type { GithubSync } from './github';
import type { SetupJobs } from './setup-jobs';
import type { Hub } from './hub';
import type { Store } from './store';
import { versionInfo } from './version';
import { normalizeRepo } from './workspace';

export class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

const bad = (msg: string) => new HttpError(400, msg);

const DEFAULT_MAX_TURNS = 8;
const MAX_MAX_TURNS = 100;
const COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function asObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('요청 본문은 JSON 객체여야 합니다.');
  return body as Record<string, unknown>;
}

function optString(o: Record<string, unknown>, key: string, opts: { nonEmpty?: boolean; max?: number } = {}) {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw bad(`'${key}'는 문자열이어야 합니다.`);
  if (opts.nonEmpty && !v.trim()) throw bad(`'${key}'는 비어 있을 수 없습니다.`);
  if (opts.max && v.length > opts.max) throw bad(`'${key}'가 너무 깁니다 (최대 ${opts.max}자).`);
  return v;
}

export function registerRoutes(
  app: FastifyInstance,
  deps: { store: Store; agents: AgentRegistry; engine: Engine; hub: Hub; github: GithubSync; jobs: SetupJobs },
) {
  const { store, agents, engine, hub, github, jobs } = deps;

  const getRoomOr404 = (id: string): Room => {
    const room = store.getRoom(id);
    if (!room) throw new HttpError(404, `방을 찾을 수 없습니다: ${id}`);
    return room;
  };

  /** keep: 이미 방에 있던 id 는 지금 등록되어 있지 않아도 그대로 둘 수 있다(제거된 어댑터가 남은 옛 방을 수정할 수 있게). */
  const parseAgentIds = (v: unknown, keep: string[] = []): string[] => {
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))
      throw bad(`'agentIds'는 문자열 배열이어야 합니다.`);
    const ids = [...new Set(v as string[])];
    const unknown = ids.filter((id) => !agents.has(id) && !keep.includes(id));
    if (unknown.length) throw bad(`알 수 없는 에이전트: ${unknown.join(', ')}`);
    return ids;
  };

  const parseDevMode = (o: Record<string, unknown>): boolean | undefined => {
    if (o.devMode === undefined) return undefined;
    if (typeof o.devMode !== 'boolean') throw bad(`'devMode'는 true/false 여야 합니다.`);
    return o.devMode;
  };

  /** undefined: 안 보냄, '': 지정 해제, 그 밖: 정리된 "owner/name" */
  const parseDevRepo = (o: Record<string, unknown>): string | undefined => {
    const raw = optString(o, 'devRepo', { max: 300 });
    if (raw === undefined) return undefined;
    if (!raw.trim()) return '';
    const repo = normalizeRepo(raw);
    if (!repo) throw bad(`'devRepo'는 GitHub 저장소여야 합니다. 예: owner/name 또는 https://github.com/owner/name`);
    return repo;
  };

  const parseMode = (v: unknown): RoomMode => {
    if (v !== 'manual' && v !== 'auto') throw bad(`'mode'는 'manual' 또는 'auto'여야 합니다.`);
    return v;
  };

  const parseMaxTurns = (v: unknown): number => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > MAX_MAX_TURNS)
      throw bad(`'maxAutoTurns'는 1~${MAX_MAX_TURNS} 사이의 정수여야 합니다.`);
    return v;
  };

  app.get('/api/version', async () => versionInfo());

  /* ---------- agents ---------- */

  app.get('/api/agents', async () => agents.list());

  app.post('/api/agents/refresh', async () => agents.refreshAll());

  /* 로그인/설치: 어댑터가 공식 명령을 새 터미널 창으로 띄우고, 서버는 완료될 때까지 상태를 재검사한다 */
  const launch = async (id: string, kind: 'login' | 'install'): Promise<SetupLaunchResult> => {
    const adapter = agents.adapter(id);
    if (!adapter) throw new HttpError(404, `에이전트를 찾을 수 없습니다: ${id}`);
    const name = agents.info(id)?.name ?? id;
    const fn = kind === 'login' ? adapter.startLogin : adapter.startInstall;
    if (typeof fn !== 'function')
      throw bad(`${name}은(는) 대시보드에서 ${kind === 'login' ? '로그인' : '설치'}를 시작할 수 없습니다.`);
    if (kind === 'install' && agents.info(id)?.setup?.installed)
      throw bad(`${name}은(는) 이미 설치되어 있습니다.`);
    let r: SetupLaunchResult;
    try {
      r = await fn.call(adapter);
    } catch (e) {
      throw new HttpError(
        500,
        `${kind === 'login' ? '로그인' : '설치'} 창을 띄우지 못했습니다: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    const result: SetupLaunchResult = {
      started: r?.started === true,
      message: typeof r?.message === 'string' ? r.message : '',
    };
    if (result.started) agents.watch(id, kind);
    return result;
  };

  /** body { mode?: 'background' | 'terminal' } (기본 background = 창 없는 SetupJob) */
  const launchWithMode = async (id: string, kind: 'login' | 'install', body: unknown): Promise<SetupLaunchResult> => {
    if (!agents.has(id)) throw new HttpError(404, `에이전트를 찾을 수 없습니다: ${id}`);
    const o = body === undefined ? {} : asObject(body);
    const mode = o.mode === undefined ? 'background' : o.mode;
    if (mode !== 'background' && mode !== 'terminal') throw bad(`'mode'는 'background' 또는 'terminal'이어야 합니다.`);
    if (mode === 'terminal') return launch(id, kind);
    if (kind === 'install' && agents.info(id)?.setup?.installed)
      throw bad(`${agents.info(id)?.name ?? id}은(는) 이미 설치되어 있습니다.`);
    const job = jobs.start(id, kind);
    return { started: true, message: job.message, job };
  };

  app.post<{ Params: { id: string } }>('/api/agents/:id/login', async (req) =>
    launchWithMode(req.params.id, 'login', req.body),
  );
  app.post<{ Params: { id: string } }>('/api/agents/:id/install', async (req) =>
    launchWithMode(req.params.id, 'install', req.body),
  );

  app.get<{ Params: { id: string } }>('/api/agents/:id/setup-job', async (req) => {
    if (!agents.has(req.params.id)) throw new HttpError(404, `에이전트를 찾을 수 없습니다: ${req.params.id}`);
    return jobs.get(req.params.id);
  });

  app.post<{ Params: { id: string } }>('/api/agents/:id/setup-job/cancel', async (req) => {
    if (!agents.has(req.params.id)) throw new HttpError(404, `에이전트를 찾을 수 없습니다: ${req.params.id}`);
    return jobs.cancel(req.params.id);
  });

  app.patch<{ Params: { id: string } }>('/api/agents/:id', async (req) => {
    const { id } = req.params;
    if (!agents.has(id)) throw new HttpError(404, `에이전트를 찾을 수 없습니다: ${id}`);
    const o = asObject(req.body);
    const body: UpdateAgentBody = {};
    const name = optString(o, 'name', { nonEmpty: true, max: 100 });
    if (name !== undefined) body.name = name;
    if (o.enabled !== undefined) {
      if (typeof o.enabled !== 'boolean') throw bad(`'enabled'는 true/false 여야 합니다.`);
      body.enabled = o.enabled;
    }
    const model = optString(o, 'model', { max: 200 });
    if (model !== undefined) {
      const options = agents.info(id)?.modelOptions ?? [];
      if (model.trim() && options.length && !options.includes(model.trim()))
        throw bad(`'model'은 ${options.join(', ')} 중 하나여야 합니다.`);
      body.model = model;
    }
    const effort = optString(o, 'effort', { max: 20 });
    if (effort !== undefined) {
      const allowed = agents.info(id)?.effortOptions ?? [];
      if (effort.trim() && !allowed.includes(effort.trim()))
        throw bad(allowed.length ? `'effort'는 ${allowed.join(', ')} 중 하나여야 합니다.` : `이 에이전트는 추론 강도 설정을 지원하지 않습니다.`);
      body.effort = effort.trim();
    }
    const sp = optString(o, 'systemPrompt', { max: 20_000 });
    if (sp !== undefined) body.systemPrompt = sp;
    const color = optString(o, 'color');
    if (color !== undefined) {
      if (!COLOR_RE.test(color)) throw bad(`'color'는 #rrggbb 형식의 hex 색이어야 합니다.`);
      body.color = color;
    }
    return agents.update(id, body);
  });

  /* ---------- rooms ---------- */

  app.get('/api/rooms', async () => store.listRooms());

  app.post('/api/rooms', async (req) => {
    const o = asObject(req.body) as Partial<Record<keyof CreateRoomBody, unknown>>;
    const name = optString(o, 'name', { nonEmpty: true, max: 200 });
    if (name === undefined) throw bad(`'name'은 필수입니다.`);
    if (o.agentIds === undefined) throw bad(`'agentIds'는 필수입니다.`);
    const topic = optString(o, 'topic', { max: 5000 });
    const room: Room = {
      id: randomUUID(),
      name: name.trim(),
      mode: o.mode === undefined ? 'manual' : parseMode(o.mode),
      agentIds: parseAgentIds(o.agentIds),
      maxAutoTurns: o.maxAutoTurns === undefined ? DEFAULT_MAX_TURNS : parseMaxTurns(o.maxAutoTurns),
      createdAt: Date.now(),
    };
    if (topic !== undefined && topic.trim()) room.topic = topic;
    const devRepo = parseDevRepo(o);
    if (devRepo) room.devRepo = devRepo;
    if (parseDevMode(o)) room.devMode = true;
    store.insertRoom(room);
    hub.broadcast({ type: 'room.created', room });
    return room;
  });

  app.patch<{ Params: { id: string } }>('/api/rooms/:id', async (req) => {
    const room = getRoomOr404(req.params.id);
    const o = asObject(req.body) as Partial<Record<keyof UpdateRoomBody, unknown>>;
    const name = optString(o, 'name', { nonEmpty: true, max: 200 });
    const topic = optString(o, 'topic', { max: 5000 });
    const next: Room = { ...room };
    if (name !== undefined) next.name = name.trim();
    if (topic !== undefined) {
      if (topic.trim()) next.topic = topic;
      else delete next.topic;
    }
    if (o.mode !== undefined) next.mode = parseMode(o.mode);
    if (o.agentIds !== undefined) next.agentIds = parseAgentIds(o.agentIds, room.agentIds);
    if (o.maxAutoTurns !== undefined) next.maxAutoTurns = parseMaxTurns(o.maxAutoTurns);
    const devRepo = parseDevRepo(o);
    if (devRepo) next.devRepo = devRepo;
    else if (devRepo === '') delete next.devRepo;
    const devMode = parseDevMode(o);
    if (devMode === true) next.devMode = true;
    else if (devMode === false) delete next.devMode;
    store.updateRoom(next);
    hub.broadcast({ type: 'room.updated', room: next });
    engine.roomUpdated(next.id);
    return next;
  });

  app.delete<{ Params: { id: string } }>('/api/rooms/:id', async (req) => {
    const room = getRoomOr404(req.params.id);
    engine.removeRoom(room.id);
    github.removeRoom(room.id);
    store.deleteRoom(room.id);
    hub.broadcast({ type: 'room.deleted', roomId: room.id });
    return { ok: true as const };
  });

  /* ---------- messages / run control ---------- */

  app.get<{ Params: { id: string } }>('/api/rooms/:id/messages', async (req) => {
    const room = getRoomOr404(req.params.id);
    return store.listMessages(room.id);
  });

  app.post<{ Params: { id: string } }>('/api/rooms/:id/messages', async (req) => {
    const room = getRoomOr404(req.params.id);
    const o = asObject(req.body) as Partial<Record<keyof SendMessageBody, unknown>>;
    const content = optString(o, 'content', { nonEmpty: true, max: 100_000 });
    if (content === undefined) throw bad(`'content'는 필수입니다.`);
    const msg = engine.postUserMessage(room, content);
    return msg;
  });

  app.post<{ Params: { id: string } }>('/api/rooms/:id/stop', async (req) => {
    const room = getRoomOr404(req.params.id);
    return engine.stop(room.id);
  });

  app.post<{ Params: { id: string } }>('/api/rooms/:id/continue', async (req) => {
    const room = getRoomOr404(req.params.id);
    return engine.continue(room.id);
  });

  app.get<{ Params: { id: string } }>('/api/rooms/:id/state', async (req) => {
    const room = getRoomOr404(req.params.id);
    return engine.state(room.id);
  });

  /* ---------- GitHub ---------- */

  app.get('/api/github/status', async () => github.status());

  app.post<{ Params: { id: string } }>('/api/rooms/:id/github/link', async (req) => {
    const room = getRoomOr404(req.params.id);
    const o = req.body === undefined ? {} : asObject(req.body);
    const repo = optString(o, 'repo', { max: 200 });
    return github.link(room.id, repo);
  });

  app.delete<{ Params: { id: string } }>('/api/rooms/:id/github/link', async (req) => {
    const room = getRoomOr404(req.params.id);
    return github.unlink(room.id);
  });

  app.post<{ Params: { id: string } }>('/api/rooms/:id/github/sync', async (req) => {
    const room = getRoomOr404(req.params.id);
    if (!room.github) throw bad('이 방은 GitHub 이슈와 연동되어 있지 않습니다.');
    return { imported: await github.syncNow(room.id) };
  });
}
