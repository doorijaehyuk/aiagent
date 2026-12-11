/**
 * API 어댑터 공통: 키 조회, 오류 → 한국어 메시지.
 */
import { friendlyError } from './cli-process';

export function envKey(...names: string[]): string | undefined {
  for (const n of names) {
    const v = process.env[n]?.trim();
    if (v) return v;
  }
  return undefined;
}

export function isAbortError(e: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  const name = (e as { name?: string } | null)?.name ?? '';
  return name === 'AbortError' || name === 'APIUserAbortError';
}

/** 오류 본문이 (중첩) JSON이면 사람이 읽을 message 만 뽑아낸다. reason 코드는 뒤에 붙인다. */
function conciseMessage(raw: string): string {
  if (!raw.includes('{')) return raw;
  const flat = raw.replace(/\\+"/g, '"').replace(/\\n/g, ' ');
  const msgs = [...flat.matchAll(/"message":\s*"([^"]+)"/g)].map((m) => m[1].trim()).filter((s) => s && !s.startsWith('{'));
  const reason = flat.match(/"reason":\s*"([A-Z_]+)"/)?.[1];
  if (!msgs.length) return raw;
  return msgs[msgs.length - 1] + (reason ? ` (${reason})` : '');
}

/** SDK 예외를 사용자용 한국어 오류로 바꾼다. status 코드를 우선 사용. */
export function apiError(agent: string, keyEnv: string, e: unknown): Error {
  const status = (e as { status?: number } | null)?.status;
  const msg = conciseMessage(e instanceof Error ? e.message : String(e));
  const hints = {
    auth: `${agent} API 키가 올바르지 않거나 권한이 없습니다. .env 의 ${keyEnv} 값을 확인하세요.`,
    quota: `${agent} API 사용량/요금 한도에 걸렸습니다. 잠시 후 다시 시도하거나 결제/한도 설정을 확인하세요.`,
    model: `${agent} API에서 이 모델을 사용할 수 없습니다. 에이전트 설정의 모델 이름을 확인하세요.`,
  };
  if (status === 401 || status === 403 || /api[_ ]key[_ ](not valid|invalid)|API_KEY_INVALID/i.test(msg)) return new Error(`${hints.auth}\n\n[원문] ${msg.slice(0, 500)}`);
  if (status === 429) return new Error(`${hints.quota}\n\n[원문] ${msg.slice(0, 500)}`);
  if (status === 404) return new Error(`${hints.model}\n\n[원문] ${msg.slice(0, 500)}`);
  if (status && status >= 500) return new Error(`${agent} API 서버 오류(${status})입니다. 잠시 후 다시 시도하세요.\n\n[원문] ${msg.slice(0, 500)}`);
  return friendlyError(`${agent} API`, msg, hints);
}
