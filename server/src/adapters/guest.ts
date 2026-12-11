/**
 * 게스트 에이전트 (kind 'guest'). 방에 연결된 공개 GitHub 이슈의 댓글로 참여하는 참여자다.
 * 서버는 게스트에게 send()를 호출하지 않는다 (동기화는 서버 코어가 담당). 방어적으로만 throw.
 */
import type { AgentAdapter, AgentChunk, Availability } from './types';

function makeGuest(def: { id: string; name: string; provider: string; color: string; aliases: string[] }): AgentAdapter {
  return {
    ...def,
    kind: 'guest',
    async checkAvailability(): Promise<Availability> {
      return { available: true };
    },
    // eslint-disable-next-line require-yield
    async *send(): AsyncIterable<AgentChunk> {
      throw new Error(`${def.name}은(는) GitHub 이슈 댓글로 참여하는 게스트라 직접 호출할 수 없습니다.`);
    },
  };
}

export function guestAdapters(): AgentAdapter[] {
  return [
    makeGuest({ id: 'muse', name: 'Muse', provider: 'meta', color: '#0866ff', aliases: ['뮤즈', 'meta muse'] }),
    makeGuest({ id: 'pickle', name: '피클', provider: 'pickle', color: '#65a30d', aliases: ['pickle'] }),
  ];
}
