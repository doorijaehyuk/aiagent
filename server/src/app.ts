/**
 * 서버 조립: 저장소/레지스트리/엔진/GitHub 동기화/Fastify 앱을 만든다 (listen 은 호출자 몫).
 * index.ts 와 테스트가 함께 쓴다.
 */
import fs from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import type { AgentAdapter } from './adapters/types';
import { AgentRegistry } from './agents';
import { Engine } from './engine';
import { GithubSync } from './github';
import { Hub } from './hub';
import { HttpError, registerRoutes } from './routes';
import { tryServeStatic } from './static';
import { isLoopbackOrigin, registerLocalOnlyGuard } from './security';
import { Store } from './store';
import { SetupJobs } from './setup-jobs';

export interface ServerParts {
  app: FastifyInstance;
  store: Store;
  hub: Hub;
  agents: AgentRegistry;
  engine: Engine;
  github: GithubSync;
  jobs: SetupJobs;
  /** 감시/폴러/실행 정리 + app.close + DB 닫기 */
  close(): Promise<void>;
}

export async function createServer(opts: {
  adapters: AgentAdapter[];
  dbPath: string;
  workdirsDir: string;
  webDist: string;
}): Promise<ServerParts> {
  const store = new Store(opts.dbPath);
  const fixed = store.cancelDanglingStreams();
  if (fixed) console.log(`[store] 끊긴 스트리밍 메시지 ${fixed}개를 cancelled 로 정리`);
  fs.mkdirSync(opts.workdirsDir, { recursive: true });

  const hub = new Hub();
  const agents = new AgentRegistry(opts.adapters, store, (list) => hub.broadcast({ type: 'agents', agents: list }));
  let github: GithubSync | undefined;
  const engine = new Engine(
    store,
    agents,
    (ev) => {
      hub.broadcast(ev);
      github?.onEvent(ev);
    },
    opts.workdirsDir,
  );
  github = new GithubSync(store, agents, engine, (ev) => hub.broadcast(ev));
  const jobs = new SetupJobs(agents, (ev) => hub.broadcast(ev));

  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'warn' } });

  // 로컬 전용 보호 (Host / Origin 검사) — 모든 라우트보다 먼저
  registerLocalOnlyGuard(app);

  // 본문 없는 POST (예: /stop) 에 content-type: application/json 이 붙어 와도 허용
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8');
    if (!text.trim()) return done(null, undefined);
    try {
      done(null, JSON.parse(text));
    } catch {
      done(new HttpError(400, '요청 본문이 올바른 JSON 이 아닙니다.'), undefined);
    }
  });

  await app.register(cors, {
    origin: (origin, cb) => cb(null, !origin || isLoopbackOrigin(origin)),
    methods: ['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
  });
  await app.register(websocket);

  app.setErrorHandler((err, _req, reply) => {
    const e = err as { statusCode?: number; message?: string };
    const status = typeof e.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 500;
    if (status >= 500) app.log.error(err);
    reply.code(status).send({ error: e.message || '서버 오류' });
  });

  app.setNotFoundHandler((req, reply) => {
    if (tryServeStatic(opts.webDist, req, reply)) return;
    reply.code(404).send({ error: `찾을 수 없습니다: ${req.method} ${req.url.split('?')[0]}` });
  });

  app.get('/ws', { websocket: true }, (socket) => {
    hub.add(socket);
    hub.send(socket, { type: 'hello', serverTime: Date.now() });
    hub.send(socket, { type: 'agents', agents: agents.list() });
    for (const job of jobs.running()) hub.send(socket, { type: 'agent.setup', job });
    socket.on('close', () => hub.remove(socket));
    socket.on('error', () => hub.remove(socket));
    // 클라이언트 → 서버 메시지는 사용하지 않음 (무시)
  });

  registerRoutes(app, { store, agents, engine, hub, github, jobs });

  let closed = false;
  return {
    app,
    store,
    hub,
    agents,
    engine,
    github,
    jobs,
    async close() {
      if (closed) return;
      closed = true;
      engine.shutdown();
      jobs.shutdown();
      github?.shutdown();
      agents.shutdown();
      try {
        await app.close();
      } catch {
        /* ignore */
      }
      store.close();
    },
  };
}
