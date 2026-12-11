/**
 * Anthropic API 어댑터 (id 'claude-api', kind 'api'). env ANTHROPIC_API_KEY.
 * 기본 모델 claude-sonnet-5-5. 대화는 멀티턴으로 매핑(prompt.ts buildChatTurns).
 * 채팅용이므로 effort 'low'(5.x 계열만), 5.5/Fable 5.2 계열엔 서버측 refusal fallback("default") 사용.
 */
import Anthropic from '@anthropic-ai/sdk';
import type { AgentAdapter, AgentChunk, AgentRequest, Availability } from './types';
import { buildChatTurns, buildSystemPrompt, createReplyFilter } from './prompt';
import { apiError, envKey, isAbortError } from './api-common';

const DEFAULT_MODEL = 'claude-sonnet-5-5';
const KEY_ENV = 'ANTHROPIC_API_KEY';

/** effort 파라미터를 받는 모델 (구형 모델에 보내면 400) */
const supportsEffort = (m: string) => /^claude-(opus|sonnet|haiku|fable|mythos)-5/.test(m) || /^claude-opus-4-[5-8]/.test(m) || /^claude-sonnet-4-6/.test(m);
/** 서버측 fallbacks:"default" 대상 */
const supportsFallback = (m: string) => /^claude-(sonnet-5-5|opus-5-5|opus-5$|fable-5-[12])/.test(m);

export const anthropicApiAdapter: AgentAdapter = {
  id: 'claude-api',
  name: 'Claude (API)',
  provider: 'anthropic',
  kind: 'api',
  defaultModel: DEFAULT_MODEL,
  color: '#c2410c',

  async checkAvailability(): Promise<Availability> {
    if (!envKey(KEY_ENV)) {
      return { available: false, reason: `ANTHROPIC_API_KEY가 설정되지 않았습니다. 프로젝트 루트 .env 에 키를 넣고 서버를 다시 시작하세요.` };
    }
    return { available: true };
  },

  async *send(req: AgentRequest): AsyncIterable<AgentChunk> {
    const apiKey = envKey(KEY_ENV);
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY가 설정되지 않았습니다. .env 를 확인하세요.');
    const client = new Anthropic({ apiKey });
    const model = req.model || DEFAULT_MODEL;
    const filter = createReplyFilter(req);
    const messages = buildChatTurns(req) as Anthropic.MessageParam[];

    try {
      const params = {
        model,
        max_tokens: 8000,
        system: buildSystemPrompt(req),
        messages,
        ...(supportsEffort(model) ? { output_config: { effort: 'low' as const } } : {}),
      };
      const stream = supportsFallback(model)
        ? client.beta.messages.stream(
            { ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } as Anthropic.Beta.Messages.MessageCreateParamsStreaming,
            { signal: req.signal },
          )
        : client.messages.stream(params as Anthropic.MessageCreateParamsStreaming, { signal: req.signal });

      let stopReason: string | null | undefined;
      for await (const ev of stream as AsyncIterable<any>) {
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
          const out = filter.push(ev.delta.text);
          if (out) yield { type: 'text', delta: out };
        } else if (ev.type === 'message_delta') {
          stopReason = ev.delta?.stop_reason;
        }
      }
      const rest = filter.flush();
      if (rest) yield { type: 'text', delta: rest };
      if (stopReason === 'refusal') {
        yield { type: 'text', delta: '\n\n(안전 정책에 따라 응답이 중단되었습니다.)' };
      }
    } catch (e) {
      if (isAbortError(e, req.signal)) return;
      throw apiError('Claude', KEY_ENV, e);
    }
  },
};
