/**
 * 로컬 전용 보호. 이 서버는 사용자 PC 에서 프로세스(CLI 로그인/설치 창 등)를 띄울 수 있으므로:
 *  - Host 헤더가 루프백(localhost / 127.x.x.x / [::1])이 아니면 거부 (DNS 리바인딩 방지) — 모든 요청
 *  - /api, /ws 에 대해 Origin 헤더가 있고 루프백 출처가 아니면 거부 — 상태를 바꾸는 요청(GET/HEAD/OPTIONS 외)과
 *    WebSocket 연결(브라우저 교차 출처 WebSocket 하이재킹 방지)
 * Vite 개발 프록시(Origin http://localhost:5173)와 서버가 직접 서빙하는 앱은 둘 다 루프백 출처라 통과한다.
 *
 * 선택(opt-in): env ALLOWED_HOSTS="dash.example.com,other.example.com" 이면 그 호스트 이름도 Host/Origin 허용 목록에 추가한다
 * (예: Cloudflare Tunnel 처럼 서버는 여전히 127.0.0.1 에만 바인드하고, 앞단 프록시가 공개 Host 헤더로 요청을 넘기는 경우).
 * 정확히 일치하는 이름만 허용 (와일드카드 없음, 포트 무시, 대소문자 무시). 기본값(빈 값)이면 동작은 예전과 같다.
 * 주의: 허용한 호스트로 들어오는 사람은 누구나 이 대시보드를 조작할 수 있으므로 앞단에서 인증(Cloudflare Access 등)을 걸어야 한다.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const LOOPBACK_NAME = /^(?:localhost|[a-z0-9-]+\.localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/** "host[:port]" → 호스트 이름 부분 (형식이 틀리면 null) */
function hostName(host: string | undefined): string | null {
  if (!host) return null;
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(host.trim());
  return m ? m[1]! : null;
}

/** "host[:port]" 가 루프백인지 */
export function isLoopbackHost(host: string | undefined): boolean {
  const name = hostName(host);
  return name !== null && LOOPBACK_NAME.test(name);
}

const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
let allowedCache: { raw: string; set: Set<string> } | undefined;

/** env ALLOWED_HOSTS (쉼표 구분 호스트 이름) → 소문자 집합. 형식이 틀린 항목(와일드카드 등)은 무시하고 경고. */
export function extraAllowedHosts(): Set<string> {
  const raw = process.env.ALLOWED_HOSTS ?? '';
  if (allowedCache?.raw === raw) return allowedCache.set;
  const set = new Set<string>();
  for (const part of raw.split(',')) {
    const h = part.trim().toLowerCase().replace(/:\d{1,5}$/, '').replace(/\.$/, '');
    if (!h) continue;
    if (HOSTNAME_RE.test(h)) set.add(h);
    else console.warn(`[security] ALLOWED_HOSTS 의 '${part.trim()}' 는 올바른 호스트 이름이 아니라 무시합니다 (와일드카드/스킴/경로 불가).`);
  }
  allowedCache = { raw, set };
  return set;
}

/** Host 헤더 허용 여부: 루프백 또는 ALLOWED_HOSTS 에 있는 이름 */
export function isAllowedHost(host: string | undefined): boolean {
  if (isLoopbackHost(host)) return true;
  const extra = extraAllowedHosts();
  if (extra.size === 0) return false;
  const name = hostName(host);
  return name !== null && extra.has(name.toLowerCase());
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

/** Origin 허용 여부: 루프백 출처 또는 ALLOWED_HOSTS 에 있는 이름의 http(s) 출처 */
export function isAllowedOrigin(origin: string): boolean {
  if (isLoopbackOrigin(origin)) return true;
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return isAllowedHost(u.host);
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
    if (!isAllowedHost(req.headers.host)) {
      deny(req, reply, '이 서버는 이 컴퓨터(localhost)에서만 접근할 수 있습니다.');
      return;
    }
    const path = req.url.split('?')[0] ?? '';
    const guarded = path === '/ws' || path.startsWith('/ws/') || path === '/api' || path.startsWith('/api/');
    const origin = req.headers.origin;
    if (guarded && origin !== undefined) {
      const isWs = path === '/ws' || path.startsWith('/ws/');
      const stateChanging = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
      if ((stateChanging || isWs) && !isAllowedOrigin(origin)) {
        deny(req, reply, '다른 사이트에서 온 요청은 허용하지 않습니다.');
        return;
      }
    }
    done();
  });
}
