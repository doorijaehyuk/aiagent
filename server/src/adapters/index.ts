/**
 * 어댑터 레지스트리. 서버 코어는 createAdapters()만 호출한다.
 * 소유: 워커 C (어댑터 추가 시 여기 등록). 서버 코어 워커는 import만 한다.
 *
 * 유료(종량제) API 에이전트는 ENABLE_PAID_API_AGENTS=1 일 때만 등록한다 (기본: 구독 CLI + 게스트만).
 */
import type { AgentAdapter } from './types';
import { mockAdapters } from './mock';
import { codexAdapter } from './codex';
import { antigravityAdapter } from './antigravity';
import { geminiAdapter } from './gemini';
import { claudeAdapter } from './claude';
import { guestAdapters } from './guest';
import { museAdapter } from './muse';
import { anthropicApiAdapter } from './anthropic-api';
import { openaiApiAdapter } from './openai-api';
import { geminiApiAdapter } from './gemini-api';
import { paidApiEnabled } from './cli-process';

/** Meta Model API 기반 Muse를 게스트 'muse'와 겹치지 않게 'muse-api'로 감싼다. */
function museApiAdapter(): AgentAdapter {
  const inner = museAdapter();
  return {
    id: 'muse-api',
    name: 'Muse (API)',
    provider: inner.provider,
    kind: 'api',
    defaultModel: inner.defaultModel,
    color: inner.color,
    checkAvailability: () => inner.checkAvailability(),
    send: (req) => inner.send(req),
  };
}

export function createAdapters(): AgentAdapter[] {
  const paid = paidApiEnabled()
    ? [anthropicApiAdapter, openaiApiAdapter, geminiApiAdapter, museApiAdapter()]
    : [];
  return [codexAdapter, geminiAdapter, antigravityAdapter, claudeAdapter, ...guestAdapters(), ...paid, ...mockAdapters()];
}
