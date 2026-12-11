/**
 * 로컬 전용 보호. 이 서버는 사용자 PC 에서 프로세스(CLI 로그인/설치 창 등)를 띄울 수 있으므로:
 *  - Host 헤더가 루프백(localhost / 127.x.x.x / [::1])이 아니면 거부 (DNS 리바인딩 방지) — 모든 요청
 *  - /api, /ws 에 대해 Origin 헤더가 있고 루프백 출처가 아니면 거부 — 상태를 바꾸는 요청(GET/HEAD/OPTIONS 외)과
 *    WebSocket 연결(브라우저 교차 출처 WebSocket 하이재킹 방지)
 * Vite 개발 프록시(Origin http://localhost:5173)와 서버가 직접 서빙하는 앱은 둘 다 루프백 출처라 통과한다.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const LOOPBACK_NAME = /^(?:localhost|[a-z0-9-]+\.localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/** "host[:port]" 가 루프백인지 */
export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(host.trim());
  if (!m) return false;
  return LOOPBACK_NAME.test(m[1]!);
}

/** Origin 헤더 값이 루프백 http(s) 출처인지 */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return isLoopbackHost(u.host);
  } catch {
    return false;
  }
}

export function registerLocalOnlyGuard(app: FastifyInstance) {
  const deny = (req: FastifyRequest, reply: FastifyReply, error: string) => {
    if (req.headers.upgrade) {
      // WebSocket 업그레이드 요청: 소켓에 직접 403 을 쓰고 닫는다 (@fastify/websocket 은 훅 응답 후 소켓을 닫지 않음)
      reply.hijack();
      const body = JSON.stringify({ error });
      const sock = req.raw.socket;
      sock.end(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      return;
    }
    reply.code(403).send({ error });
  };
  app.addHook('onRequest', (req, reply, done) => {
    if (!isLoopbackHost(req.headers.host)) {
      deny(req, reply, '이 서버는 이 컴퓨터(localhost)에서만 접근할 수 있습니다.');
      return;
    }
    const path = req.url.split('?')[0] ?? '';
    const guarded = path === '/ws' || path.startsWith('/ws/') || path === '/api' || path.startsWith('/api/');
    const origin = req.headers.origin;
    if (guarded && origin !== undefined) {
      const isWs = path === '/ws' || path.startsWith('/ws/');
      const stateChanging = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
      if ((stateChanging || isWs) && !isLoopbackOrigin(origin)) {
        deny(req, reply, '다른 사이트에서 온 요청은 허용하지 않습니다.');
        return;
      }
    }
    done();
  });
}
