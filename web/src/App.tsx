import { useEffect, useMemo, useState } from 'react';
import type { Room } from '../../shared/protocol';
import { AgentDialog } from './components/AgentDialog';
import { ChatView } from './components/ChatView';
import { RoomDialog } from './components/RoomDialog';
import { Sidebar } from './components/Sidebar';
import { Icon, Spinner } from './components/ui';
import { useStore } from './lib/store';
import { cx } from './lib/util';
import { SetupPanels } from './components/Setup';

const NARROW = '(max-width: 900px)';

function useTheme() {
  const pref = useStore((s) => s.themePref);
  useEffect(() => {
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const dark = pref === 'dark' || (pref === 'system' && mq.matches);
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    };
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [pref]);
}

export function App() {
  useTheme();
  const rooms = useStore((s) => s.rooms);
  const agentsList = useStore((s) => s.agents);
  const selectedId = useStore((s) => s.selectedRoomId);
  const selectRoom = useStore((s) => s.selectRoom);
  const bootstrapped = useStore((s) => s.bootstrapped);
  const bootError = useStore((s) => s.bootError);
  const conn = useStore((s) => s.conn);
  const everConnected = useStore((s) => s.everConnected);
  const toasts = useStore((s) => s.toasts);
  const dismissToast = useStore((s) => s.dismissToast);

  const [narrow, setNarrow] = useState(() => matchMedia(NARROW).matches);
  const [sidebarShown, setSidebarShown] = useState(() => !matchMedia(NARROW).matches);
  const [roomDialog, setRoomDialog] = useState<null | { room?: Room; section?: 'github' }>(null);
  const [agentDialog, setAgentDialog] = useState<string | null>(null);

  useEffect(() => {
    const mq = matchMedia(NARROW);
    const on = () => {
      setNarrow(mq.matches);
      setSidebarShown(!mq.matches);
    };
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);

  // 소문자 id -> 에이전트
  const agents = useMemo(() => new Map(agentsList.map((a) => [a.id.toLowerCase(), a])), [agentsList]);
  const room = rooms.find((r) => r.id === selectedId);
  const dialogAgent = agentDialog ? agentsList.find((a) => a.id === agentDialog) : undefined;

  // 선택된 방을 보고 있으면 읽음 처리
  const unreadHere = useStore((s) => (selectedId ? s.unread[selectedId] : 0));
  useEffect(() => {
    if (selectedId && unreadHere) selectRoom(selectedId);
  }, [selectedId, unreadHere, selectRoom]);

  const disconnected = conn !== 'open' && (everConnected || !!bootError);

  return (
    <div className={cx('app', sidebarShown && 'sb-shown', narrow && 'narrow')}>
      {disconnected && (
        <div className="conn-banner" role="status">
          <Icon name="wifiOff" size={14} />
          {everConnected ? '연결 끊김 — 재연결 중…' : '서버에 연결할 수 없습니다 — 재시도 중…'}
          <Spinner size={12} />
        </div>
      )}
      <Sidebar
        onNewRoom={() => {
          setRoomDialog({});
          if (narrow) setSidebarShown(false);
        }}
        onOpenAgent={(id) => setAgentDialog(id)}
        onPicked={() => narrow && setSidebarShown(false)}
      />
      {narrow && sidebarShown && <div className="sb-backdrop" onClick={() => setSidebarShown(false)} />}

      <main className="main">
        {!bootstrapped ? (
          <div className="placeholder">
            {bootError ? (
              <div className="empty-card">
                <div className="empty-icon danger">
                  <Icon name="wifiOff" size={26} />
                </div>
                <h2>서버에 연결할 수 없습니다</h2>
                <p className="muted">{bootError}</p>
                <p className="muted small">백엔드(포트 4317)가 실행 중인지 확인하세요. 자동으로 다시 시도합니다.</p>
              </div>
            ) : (
              <div className="center-note">
                <Spinner /> 불러오는 중…
              </div>
            )}
          </div>
        ) : room ? (
          <ChatView
            room={room}
            agents={agents}
            onEdit={(section) => setRoomDialog({ room, section })}
            onToggleSidebar={() => setSidebarShown((v) => !v)}
          />
        ) : (
          <div className="placeholder">
            <button className="icon-btn floating-toggle" onClick={() => setSidebarShown((v) => !v)} aria-label="사이드바">
              <Icon name="sidebar" size={18} />
            </button>
            <div className="empty-card">
              <div className="empty-icon">
                <Icon name="chat" size={28} />
              </div>
              <h2>{rooms.length === 0 ? '첫 채팅방을 만들어 보세요' : '채팅방을 선택하세요'}</h2>
              <p className="muted">
                여러 AI를 한 방에 모아 질문하고, 서로 토론하게 할 수 있습니다.
                <br />
                수동 모드에서는 <span className="mention static">@멘션</span>한 AI만, 자동 모드에서는 AI들이 차례로 답합니다.
              </p>
              {agentsList.length > 0 && !agentsList.some((a) => a.available) && (
                <p className="note warn">지금 사용 가능한 에이전트가 없습니다. 왼쪽 목록에서 사용 불가 사유를 확인하세요.</p>
              )}
              <button className="btn primary" onClick={() => setRoomDialog({})}>
                <Icon name="plus" size={15} /> 새 채팅방
              </button>
            </div>
          </div>
        )}
      </main>

      {roomDialog && (
        <RoomDialog
          room={roomDialog.room ? (rooms.find((r) => r.id === roomDialog.room!.id) ?? roomDialog.room) : undefined}
          section={roomDialog.section}
          agents={agentsList}
          onClose={() => setRoomDialog(null)}
          onCreated={(r) => selectRoom(r.id)}
        />
      )}
      {dialogAgent && <AgentDialog key={dialogAgent.id} agent={dialogAgent} onClose={() => setAgentDialog(null)} />}

      <SetupPanels />

      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={cx('toast', t.kind)} onClick={() => dismissToast(t.id)}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}
