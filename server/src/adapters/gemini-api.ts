/**
 * Google Gemini API 어댑터 (id 'gemini-api', kind 'api'). env GEMINI_API_KEY 또는 GOOGLE_API_KEY.
 * generateContentStream 스트리밍. 기본 모델 gemini-3.8-flash (공식 문서의 Stable 범용 최신 모델).
 */
import { GoogleGenAI, type Content } from '@google/genai';
import type { AgentAdapter, AgentChunk, AgentRequest, Availability } from './types';
import { buildChatTurns, buildSystemPrompt, createReplyFilter } from './prompt';
import { apiError, envKey, isAbortError } from './api-common';

const DEFAULT_MODEL = 'gemini-3.8-flash';

export const geminiApiAdapter: AgentAdapter = {
  id: 'gemini-api',
  name: 'Gemini (API)',
  provider: 'google',
  kind: 'api',
  defaultModel: DEFAULT_MODEL,
  color: '#1a73e8',

  async checkAvailability(): Promise<Availability> {
    if (!envKey('GEMINI_API_KEY', 'GOOGLE_API_KEY')) {
      return { available: false, reason: 'GEMINI_API_KEY(또는 GOOGLE_API_KEY)가 설정되지 않았습니다. 프로젝트 루트 .env 에 키를 넣고 서버를 다시 시작하세요.' };
    }
    return { available: true };
  },

  async *send(req: AgentRequest): AsyncIterable<AgentChunk> {
    const apiKey = envKey('GEMINI_API_KEY', 'GOOGLE_API_KEY');
    if (!apiKey) throw new Error('GEMINI_API_KEY가 설정되지 않았습니다. .env 를 확인하세요.');
    const ai = new GoogleGenAI({ apiKey });
    const filter = createReplyFilter(req);
    const contents: Content[] = buildChatTurns(req).map((t) => ({
      role: t.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: t.content }],
    }));

    try {
      const stream = await ai.models.generateContentStream({
        model: req.model || DEFAULT_MODEL,
        contents,
        config: { systemInstruction: buildSystemPrompt(req), abortSignal: req.signal },
      });
      for await (const chunk of stream) {
        if (req.signal.aborted) return;
        const text = chunk.text;
        if (text) {
          const out = filter.push(text);
          if (out) yield { type: 'text', delta: out };
        }
      }
      const rest = filter.flush();
      if (rest) yield { type: 'text', delta: rest };
    } catch (e) {
      if (isAbortError(e, req.signal)) return;
      throw apiError('Gemini', 'GEMINI_API_KEY', e);
    }
  },
};
