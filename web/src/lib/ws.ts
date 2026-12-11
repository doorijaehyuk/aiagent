import type { ServerEvent } from '../../../shared/protocol';
import { restoreSetupJobs, useSetup } from './setup';
import { useStore } from './store';

/** 단일 WebSocket 연결. 끊기면 지수 백오프로 재연결하고, 재연결 시 상태를 다시 맞춘다. */
export function startSocket(): () => void {
  let ws: WebSocket | null = null;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let connectedOnce = false;

  const url = () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

  const schedule = () => {
    if (stopped || timer) return;
    const base = Math.min(10000, 500 * 2 ** attempt);
    const delay = base / 2 + Math.random() * (base / 2);
    attempt++;
    timer = setTimeout(() => {
      timer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (stopped) return;
    const st = useStore.getState();
    st.setConn('connecting');
    let sock: WebSocket;
    try {
      sock = new WebSocket(url());
    } catch {
      st.setConn('closed');
      schedule();
      return;
    }
    ws = sock;
    sock.onopen = () => {
      attempt = 0;
      useStore.getState().setConn('open');
      if (connectedOnce) void useStore.getState().resync().then(restoreSetupJobs);
      else if (useStore.getState().bootError) void useStore.getState().bootstrap().then(restoreSetupJobs);
      connectedOnce = true;
    };
    sock.onmessage = (e) => {
      if (typeof e.data !== 'string') return;
      let ev: ServerEvent;
      try {
        ev = JSON.parse(e.data) as ServerEvent;
      } catch {
        return;
      }
      if (!ev || typeof ev !== 'object' || !('type' in ev)) return;
      if (ev.type === 'agent.setup') useSetup.getState().onJob(ev.job);
      else useStore.getState().applyEvent(ev);
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      useStore.getState().setConn('closed');
      schedule();
    };
    sock.onerror = () => {
      // onclose가 뒤따라 호출된다
    };
  };

  // 탭이 다시 보이거나 네트워크가 돌아오면 바로 재시도
  const kick = () => {
    if (stopped || ws) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    attempt = 0;
    connect();
  };
  window.addEventListener('online', kick);
  const onVis = () => {
    if (document.visibilityState === 'visible') kick();
  };
  document.addEventListener('visibilitychange', onVis);

  connect();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    window.removeEventListener('online', kick);
    document.removeEventListener('visibilitychange', onVis);
    ws?.close();
  };
}
