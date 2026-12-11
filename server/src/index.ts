/**
 * 서버 진입점. env.ts 를 가장 먼저 import 해서 어댑터 모듈이 평가되기 전에 .env 를 로드한다.
 */
import { DB_PATH, WEB_DIST, WORKDIRS_DIR } from './env';
import fs from 'node:fs';
import { createAdapters } from './adapters/index';
import type { AgentAdapter } from './adapters/types';
import { createServer } from './app';

const PORT = Number(process.env.PORT) || 4317;
const HOST = '127.0.0.1';

let adapters: AgentAdapter[] = [];
try {
  adapters = createAdapters();
} catch (e) {
  console.error('[agents] createAdapters() 실패:', e);
}

const server = await createServer({ adapters, dbPath: DB_PATH, workdirsDir: WORKDIRS_DIR, webDist: WEB_DIST });

// 가용성 검사: 서버 시작을 막지 않음
void server.agents.refreshAll().then((list) => {
  const summary = list.map((a) => `${a.id}:${a.available ? 'ok' : `x(${a.unavailableReason ?? ''})`}`).join(', ');
  console.log(`[agents] ${summary || '(등록된 에이전트 없음)'}`);
});

let closing = false;
async function shutdown(sig: string) {
  if (closing) return;
  closing = true;
  console.log(`[server] ${sig} — 종료 중`);
  await server.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await server.app.listen({ port: PORT, host: HOST });
  server.github.start();
  console.log(`[server] http://${HOST}:${PORT}  (ws: /ws, web dist: ${fs.existsSync(WEB_DIST) ? WEB_DIST : '없음'})`);
} catch (e) {
  console.error('[server] listen 실패:', e);
  process.exit(1);
}
