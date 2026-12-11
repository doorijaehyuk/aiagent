/**
 * OpenAI API 어댑터 (id 'gpt-api', kind 'api'). env OPENAI_API_KEY.
 * Responses API 스트리밍(response.output_text.delta). 기본 모델 gpt-6.2-sol
 * (공식 문서상 일상 작업용 기본 추천 모델; 최상위는 gpt-6.2-astra — req.model로 지정 가능).
 */
import OpenAI from 'openai';
import type { AgentAdapter, AgentChunk, AgentRequest, Availability } from './types';
import { buildChatTurns, buildSystemPrompt, createReplyFilter } from './prompt';
import { apiError, envKey, isAbortError } from './api-common';

const DEFAULT_MODEL = 'gpt-6.2-sol';
const KEY_ENV = 'OPENAI_API_KEY';

export const openaiApiAdapter: AgentAdapter = {
  id: 'gpt-api',
  name: 'GPT (API)',
  provider: 'openai',
  kind: 'api',
  defaultModel: DEFAULT_MODEL,
  color: '#0ea5e9',

  async checkAvailability(): Promise<Availability> {
    if (!envKey(KEY_ENV)) {
      return { available: false, reason: 'OPENAI_API_KEY가 설정되지 않았습니다. 프로젝트 루트 .env 에 키를 넣고 서버를 다시 시작하세요.' };
    }
    return { available: true };
  },

  async *send(req: AgentRequest): AsyncIterable<AgentChunk> {
    const apiKey = envKey(KEY_ENV);
    if (!apiKey) throw new Error('OPENAI_API_KEY가 설정되지 않았습니다. .env 를 확인하세요.');
    const client = new OpenAI({ apiKey });
    const filter = createReplyFilter(req);

    try {
      const stream = await client.responses.create(
        {
          model: req.model || DEFAULT_MODEL,
          instructions: buildSystemPrompt(req),
          input: buildChatTurns(req).map((t) => ({ role: t.role, content: t.content })),
          stream: true,
          store: false,
        },
        { signal: req.signal },
      );
      for await (const ev of stream) {
        if (ev.type === 'response.output_text.delta') {
          const out = filter.push(ev.delta);
          if (out) yield { type: 'text', delta: out };
        } else if (ev.type === 'response.failed') {
          throw Object.assign(new Error(ev.response.error?.message ?? 'response.failed'), { status: undefined });
        } else if (ev.type === 'error') {
          throw new Error(ev.message);
        }
      }
      const rest = filter.flush();
      if (rest) yield { type: 'text', delta: rest };
    } catch (e) {
      if (isAbortError(e, req.signal)) return;
      throw apiError('OpenAI', KEY_ENV, e);
    }
  },
};
