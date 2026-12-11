/**
 * 개발/테스트용 가짜 에이전트. 환경변수 MOCK_AGENTS=1 일 때만 등록된다.
 * 외부 호출 없이 스트리밍·멘션 연쇄·자동 토론을 검증하는 용도.
 */
import type { AgentAdapter, AgentChunk, AgentRequest } from './types';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeMock(id: string, name: string, color: string): AgentAdapter {
  return {
    id,
    name,
    provider: 'mock',
    kind: 'mock',
    color,
    async checkAvailability() {
      return { available: true };
    },
    async *send(req: AgentRequest): AsyncIterable<AgentChunk> {
      const last = req.history[req.history.length - 1];
      const other = req.others[0];
      const text =
        `(${name}) "${(last?.content ?? '').slice(0, 40)}"에 대한 모의 응답입니다.` +
        (other && Math.random() < 0.5 ? ` @${other.id} 생각은 어때요?` : '');
      for (const ch of text.match(/.{1,6}/gs) ?? []) {
        if (req.signal.aborted) return;
        await sleep(60);
        yield { type: 'text', delta: ch };
      }
    },
  };
}

export function mockAdapters(): AgentAdapter[] {
  if (process.env.MOCK_AGENTS !== '1') return [];
  return [makeMock('mock-a', 'Mock A', '#8b5cf6'), makeMock('mock-b', 'Mock B', '#f59e0b')];
}
