import { create } from 'zustand';
import type { AgentInfo, Room, RoomRunState, ServerEvent } from '../../../shared/protocol';
import { api, errorText } from './api';
import { mergeMessages, reduceEvent, upsertById, type DataState } from './reducer';

export type ConnStatus = 'connecting' | 'open' | 'closed';
export type ThemePref = 'system' | 'light' | 'dark';

export interface Toast {
  id: number;
  text: string;
  kind: 'error' | 'info' | 'success';
}

interface AppState extends DataState {
  bootstrapped: boolean;
  bootError: string | null;
  conn: ConnStatus;
  everConnected: boolean;
  /** roomId -> 메시지 불러오는 중 */
  loadingRooms: Record<string, boolean>;
  toasts: Toast[];
  themePref: ThemePref;

  applyEvent: (ev: ServerEvent) => void;
  setConn: (c: ConnStatus) => void;
  bootstrap: () => Promise<void>;
  resync: () => Promise<void>;
  selectRoom: (id: string | null) => void;
  loadRoom: (id: string) => Promise<void>;
  upsertRoom: (r: Room) => void;
  removeRoom: (id: string) => void;
  upsertAgent: (a: AgentInfo) => void;
  setAgents: (a: AgentInfo[]) => void;
  setRunState: (s: RoomRunState) => void;
  toast: (text: string, kind?: Toast['kind']) => void;
  dismissToast: (id: number) => void;
  setThemePref: (t: ThemePref) => void;
}

const LAST_ROOM_KEY = 'aiagent.lastRoom';
const THEME_KEY = 'aiagent.theme';

function readLS(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeLS(key: string, v: string | null) {
  try {
    if (v === null) localStorage.removeItem(key);
    else localStorage.setItem(key, v);
  } catch {
    /* ignore */
  }
}

let toastSeq = 1;

export const useStore = create<AppState>((set, get) => ({
  agents: [],
  rooms: [],
  messages: {},
  runStates: {},
  unread: {},
  selectedRoomId: readLS(LAST_ROOM_KEY),
  bootstrapped: false,
  bootError: null,
  conn: 'connecting',
  everConnected: false,
  loadingRooms: {},
  toasts: [],
  themePref: (readLS(THEME_KEY) as ThemePref) || 'system',

  applyEvent: (ev) => {
    const s = get();
    const patch = reduceEvent(s, ev);
    if (!patch) return;
    set(patch);
    if (patch.selectedRoomId !== undefined && patch.selectedRoomId !== s.selectedRoomId) {
      writeLS(LAST_ROOM_KEY, patch.selectedRoomId);
      if (patch.selectedRoomId) void get().loadRoom(patch.selectedRoomId);
    }
  },

  setConn: (c) => set(c === 'open' ? { conn: c, everConnected: true } : { conn: c }),

  bootstrap: async () => {
    try {
      const [agents, rooms] = await Promise.all([api.agents(), api.rooms()]);
      let sel = get().selectedRoomId;
      if (!sel || !rooms.some((r) => r.id === sel)) sel = rooms[0]?.id ?? null;
      set({ agents, rooms, bootstrapped: true, bootError: null, selectedRoomId: sel });
      writeLS(LAST_ROOM_KEY, sel);
      if (sel) await get().loadRoom(sel);
    } catch (e) {
      set({ bootError: errorText(e) });
      setTimeout(() => {
        if (!get().bootstrapped) void get().bootstrap();
      }, 3000);
    }
  },

  /** 재연결 후: 에이전트/방 목록과 열린 방의 메시지·상태를 다시 받는다 */
  resync: async () => {
    try {
      const [agents, rooms] = await Promise.all([api.agents(), api.rooms()]);
      const s = get();
      const ids = new Set(rooms.map((r) => r.id));
      // 사라진 방의 캐시는 버리고, 열린 방 외 캐시는 다시 열 때 새로 받도록 무효화
      const messages: DataState['messages'] = {};
      const sel = s.selectedRoomId && ids.has(s.selectedRoomId) ? s.selectedRoomId : (rooms[0]?.id ?? null);
      if (sel && s.messages[sel]) messages[sel] = s.messages[sel];
      set({ agents, rooms, messages, selectedRoomId: sel, bootstrapped: true, bootError: null });
      writeLS(LAST_ROOM_KEY, sel);
      if (sel) await get().loadRoom(sel);
    } catch (e) {
      get().toast(`다시 불러오기 실패: ${errorText(e)}`);
    }
  },

  selectRoom: (id) => {
    const s = get();
    const unread = { ...s.unread };
    if (id) delete unread[id];
    set({ selectedRoomId: id, unread });
    writeLS(LAST_ROOM_KEY, id);
    if (id && !s.messages[id]) void get().loadRoom(id);
  },

  loadRoom: async (id) => {
    set((s) => ({
      loadingRooms: { ...s.loadingRooms, [id]: true },
      // WS로 오는 새 메시지를 놓치지 않도록 먼저 빈 버킷을 만든다
      messages: s.messages[id] ? s.messages : { ...s.messages, [id]: [] },
    }));
    try {
      const [msgs, state] = await Promise.all([api.messages(id), api.state(id).catch(() => null)]);
      set((s) => {
        const loadingRooms = { ...s.loadingRooms };
        delete loadingRooms[id];
        if (!s.rooms.some((r) => r.id === id) && s.bootstrapped) return { loadingRooms };
        return {
          loadingRooms,
          messages: { ...s.messages, [id]: mergeMessages(s.messages[id], msgs) },
          runStates: state ? { ...s.runStates, [id]: state } : s.runStates,
        };
      });
    } catch (e) {
      set((s) => {
        const loadingRooms = { ...s.loadingRooms };
        delete loadingRooms[id];
        const messages = { ...s.messages };
        if (messages[id]?.length === 0) delete messages[id];
        return { loadingRooms, messages };
      });
      get().toast(`메시지를 불러오지 못했습니다: ${errorText(e)}`);
    }
  },

  upsertRoom: (r) => set((s) => ({ rooms: upsertById(s.rooms, r) })),
  removeRoom: (id) => get().applyEvent({ type: 'room.deleted', roomId: id }),
  upsertAgent: (a) => set((s) => ({ agents: upsertById(s.agents, a) })),
  setAgents: (agents) => set({ agents }),
  setRunState: (st) => set((s) => ({ runStates: { ...s.runStates, [st.roomId]: st } })),

  toast: (text, kind = 'error') => {
    const id = toastSeq++;
    set((s) => ({ toasts: [...s.toasts.slice(-3), { id, text, kind }] }));
    setTimeout(() => get().dismissToast(id), kind === 'info' ? 3000 : 6000);
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  setThemePref: (t) => {
    writeLS(THEME_KEY, t === 'system' ? null : t);
    set({ themePref: t });
  },
}));

export function agentMap(agents: AgentInfo[]): Map<string, AgentInfo> {
  return new Map(agents.map((a) => [a.id, a]));
}
