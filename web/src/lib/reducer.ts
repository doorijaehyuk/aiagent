import type { AgentInfo, Message, Room, RoomRunState, ServerEvent } from '../../../shared/protocol';

/** 서버 이벤트로 갱신되는 순수 데이터 상태 */
export interface DataState {
  agents: AgentInfo[];
  rooms: Room[];
  /** roomId -> 메시지(오래된 순). 키가 없으면 아직 불러오지 않은 방 */
  messages: Record<string, Message[]>;
  runStates: Record<string, RoomRunState>;
  unread: Record<string, number>;
  selectedRoomId: string | null;
}

export function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i === -1) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

function upsertMessage(list: Message[], msg: Message): Message[] {
  const i = list.findIndex((m) => m.id === msg.id);
  if (i !== -1) {
    const next = list.slice();
    next[i] = msg;
    return next;
  }
  // 보통 맨 뒤에 붙지만 createdAt 순서를 유지
  if (list.length === 0 || list[list.length - 1].createdAt <= msg.createdAt) return [...list, msg];
  const next = [...list, msg];
  next.sort((a, b) => a.createdAt - b.createdAt);
  return next;
}

/**
 * REST로 받은 메시지 목록과 로컬(WS로 받은) 목록 병합.
 * 서버 목록이 기준이지만, 스트리밍 중인 메시지는 로컬 쪽 내용이 더 최신일 수 있다.
 * 요청 이후 WS로 도착한(서버 목록에 없는) 메시지도 보존한다.
 */
export function mergeMessages(local: Message[] | undefined, server: Message[]): Message[] {
  if (!local || local.length === 0) return server;
  const byId = new Map(local.map((m) => [m.id, m]));
  const seen = new Set<string>();
  const out: Message[] = server.map((s) => {
    seen.add(s.id);
    const l = byId.get(s.id);
    if (l && s.status === 'streaming' && l.status !== 'streaming') return l; // 로컬이 이미 최종본
    if (l && l.status === 'streaming' && s.status === 'streaming' && l.content.length > s.content.length) return l;
    return s;
  });
  const lastServerTime = server.length ? server[server.length - 1].createdAt : -Infinity;
  for (const l of local) {
    if (!seen.has(l.id) && l.createdAt >= lastServerTime) out.push(l);
  }
  out.sort((a, b) => a.createdAt - b.createdAt);
  return out;
}

/** 서버 이벤트 하나를 적용. 바뀐 필드만 돌려준다 (변경 없으면 null). */
export function reduceEvent(s: DataState, ev: ServerEvent): Partial<DataState> | null {
  switch (ev.type) {
    case 'hello':
      return null;
    case 'agents':
      return { agents: ev.agents };
    case 'room.created':
    case 'room.updated':
      return { rooms: upsertById(s.rooms, ev.room) };
    case 'room.deleted': {
      const rooms = s.rooms.filter((r) => r.id !== ev.roomId);
      const messages = { ...s.messages };
      delete messages[ev.roomId];
      const runStates = { ...s.runStates };
      delete runStates[ev.roomId];
      const unread = { ...s.unread };
      delete unread[ev.roomId];
      const selectedRoomId =
        s.selectedRoomId === ev.roomId ? (rooms[0]?.id ?? null) : s.selectedRoomId;
      return { rooms, messages, runStates, unread, selectedRoomId };
    }
    case 'message.created': {
      const m = ev.message;
      const patch: Partial<DataState> = {};
      const cur = s.messages[m.roomId];
      if (cur) patch.messages = { ...s.messages, [m.roomId]: upsertMessage(cur, m) };
      if (m.roomId !== s.selectedRoomId && m.authorType !== 'user') {
        patch.unread = { ...s.unread, [m.roomId]: (s.unread[m.roomId] ?? 0) + 1 };
      }
      return patch;
    }
    case 'message.delta': {
      const cur = s.messages[ev.roomId];
      if (!cur) return null;
      const i = cur.findIndex((m) => m.id === ev.messageId);
      if (i === -1) return null;
      const next = cur.slice();
      next[i] = { ...cur[i], content: cur[i].content + ev.delta };
      return { messages: { ...s.messages, [ev.roomId]: next } };
    }
    case 'message.updated': {
      const m = ev.message;
      const cur = s.messages[m.roomId];
      if (!cur) return null;
      return { messages: { ...s.messages, [m.roomId]: upsertMessage(cur, m) } };
    }
    case 'room.state':
      return { runStates: { ...s.runStates, [ev.state.roomId]: ev.state } };
    default: {
      // 알 수 없는 이벤트는 무시 (계약이 확장돼도 깨지지 않도록)
      return null;
    }
  }
}
