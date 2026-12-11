/**
 * Meta Muse (Meta Model API) 어댑터.
 * OpenAI 호환 Chat Completions 엔드포인트를 fetch + SSE로 직접 호출한다.
 *   POST {MUSE_BASE_URL}/chat/completions  (기본 https://api.meta.ai/v1)
 *   Authorization: Bearer {META_MODEL_API_KEY | MODEL_API_KEY}
 * 문서: https://dev.meta.ai/docs/quickstart , https://dev.meta.ai/docs/cookbook/streaming-responses
 */
import type { AgentAdapter, AgentChunk, AgentRequest } from './types';
import { buildSystemPrompt, buildTranscript } from './prompt';

const DEFAULT_BASE_URL = 'https://api.meta.ai/v1';
const DEFAULT_MODEL = 'muse-spark-1.3';

function getApiKey(): string | undefined {
  const key = process.env.META_MODEL_API_KEY?.trim() || process.env.MODEL_API_KEY?.trim();
  return key || undefined;
}

function getBaseUrl(): string {
  return (process.env.MUSE_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function httpErrorMessage(status: number, model: string, raw: string): string {
  let prefix: string;
  switch (status) {
    case 400:
      prefix = 'Muse 요청 형식 오류(400)입니다.';
      break;
    case 401:
      prefix = 'Muse API 키가 올바르지 않습니다(401). META_MODEL_API_KEY 값을 확인하세요.';
      break;
    case 403:
      prefix = 'Muse API 접근이 거부되었습니다(403). 해당 지역 또는 결제 설정이 지원되지 않을 수 있습니다.';
      break;
    case 404:
      prefix = `모델을 찾을 수 없습니다(404). 모델 id "${model}"를 확인하세요.`;
      break;
    case 429:
      prefix = 'Muse API 요청 한도를 초과했습니다(429). 잠시 후 다시 시도하거나 결제 한도를 확인하세요.';
      break;
    default:
      prefix = status >= 500 ? `Muse 서버 오류(${status})입니다.` : `Muse API 오류(${status})입니다.`;
  }
  const detail = raw.trim().slice(0, 500);
  return detail ? `${prefix} 원본: ${detail}` : prefix;
}

/** SSE 바이트 스트림을 data: 페이로드 단위로 분리 */
async function* readSseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];
  const reader = body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        let line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') {
          if (dataLines.length) {
            yield dataLines.join('\n');
            dataLines = [];
          }
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).replace(/^ /, ''));
        }
        // event:, id:, 주석(:) 줄은 무시
      }
    }
    buffer += decoder.decode();
    if (buffer.startsWith('data:')) dataLines.push(buffer.slice(5).replace(/^ /, ''));
    if (dataLines.length) yield dataLines.join('\n');
  } finally {
    reader.releaseLock();
  }
}

export function museAdapter(): AgentAdapter {
  return {
    id: 'muse',
    name: 'Muse',
    provider: 'meta',
    kind: 'api',
    defaultModel: DEFAULT_MODEL,
    color: '#0866ff',

    async checkAvailability() {
      if (getApiKey()) return { available: true };
      return {
        available: false,
        reason:
          'Meta Model API 키가 없습니다. dev.meta.ai 에서 API 키를 발급받아 .env 의 META_MODEL_API_KEY 에 넣어 주세요.',
      };
    },

    async *send(req: AgentRequest): AsyncIterable<AgentChunk> {
      const apiKey = getApiKey();
      if (!apiKey) {
        throw new Error(
          'Meta Model API 키가 없습니다. dev.meta.ai 에서 발급받아 .env 의 META_MODEL_API_KEY 에 설정하세요.',
        );
      }
      const model = req.model ?? DEFAULT_MODEL;
      const url = `${getBaseUrl()}/chat/completions`;

      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
          },
          body: JSON.stringify({
            model,
            stream: true,
            messages: [
              { role: 'system', content: buildSystemPrompt(req) },
              { role: 'user', content: buildTranscript(req) },
            ],
          }),
          signal: req.signal,
        });
      } catch (err) {
        if (req.signal.aborted) return;
        const msg = err instanceof Error ? `${err.message}${err.cause ? ` (${String((err.cause as Error).message ?? err.cause)})` : ''}` : String(err);
        throw new Error(`Muse API 서버에 연결하지 못했습니다(네트워크 오류). 원본: ${msg}`);
      }

      if (!res.ok) {
        const raw = await res.text().catch(() => '');
        throw new Error(httpErrorMessage(res.status, model, raw));
      }
      if (!res.body) throw new Error('Muse API 응답 본문이 비어 있습니다.');

      const contentType = res.headers.get('content-type') ?? '';
      try {
        // 서버가 스트리밍 대신 일반 JSON으로 답한 경우
        if (contentType.includes('application/json')) {
          const json = (await res.json()) as { choices?: { message?: { content?: string | null } }[] };
          const text = json.choices?.[0]?.message?.content;
          if (text) yield { type: 'text', delta: text };
          return;
        }

        for await (const data of readSseData(res.body)) {
          if (req.signal.aborted) return;
          if (data === '[DONE]') return;
          let parsed: {
            choices?: { delta?: { content?: string | null } }[];
            error?: { message?: string };
          };
          try {
            parsed = JSON.parse(data);
          } catch {
            continue; // 알 수 없는 페이로드는 무시
          }
          if (parsed.error) {
            throw new Error(`Muse API 스트림 오류입니다. 원본: ${parsed.error.message ?? data.slice(0, 300)}`);
          }
          // reasoning 관련 delta 필드는 무시하고 content만 내보낸다
          const delta = parsed.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta.length > 0) yield { type: 'text', delta };
        }
      } catch (err) {
        if (req.signal.aborted) return;
        if (err instanceof Error && err.message.startsWith('Muse')) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Muse 응답을 받는 중 연결이 끊겼습니다. 원본: ${msg}`);
      }
    },
  };
}
