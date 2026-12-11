import { useState } from 'react';
import type { AgentInfo, Room, RoomMode, RoomRunState } from '../../../shared/protocol';
import { api, errorText } from '../lib/api';
import { useStore } from '../lib/store';
import { agentName, cx, GUEST_TIP } from '../lib/util';
import { Avatar, GithubMark, Icon, Spinner } from './ui';

const MODE_HELP: Record<RoomMode, string> = {
  manual: '수동: @멘션한 AI만 응답',
  auto: '자동: AI들이 차례로 토론',
};

export function RoomHeader({
  room,
  run,
  agents,
  onEdit,
  onToggleSidebar,
}: {
  room: Room;
  run: RoomRunState | undefined;
  agents: Map<string, AgentInfo>;
  onEdit: (section?: 'github') => void;
  onToggleSidebar: () => void;
}) {
  const toast = useStore((s) => s.toast);
  const upsertRoom = useStore((s) => s.upsertRoom);
  const setRunState = useStore((s) => s.setRunState);
  const [busy, setBusy] = useState<null | 'mode' | 'stop' | 'continue'>(null);
  const running = !!run?.running;

  const setMode = async (mode: RoomMode) => {
    if (mode === room.mode || busy) return;
    setBusy('mode');
    try {
      upsertRoom(await api.updateRoom(room.id, { mode }));
    } catch (e) {
      toast(`모드 변경 실패: ${errorText(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const act = async (kind: 'stop' | 'continue') => {
    setBusy(kind);
    try {
      setRunState(await (kind === 'stop' ? api.stop(room.id) : api.cont(room.id)));
    } catch (e) {
      toast(`${kind === 'stop' ? '중지' : '이어서 토론'} 실패: ${errorText(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const get = (id: string) => agents.get(id.toLowerCase());
  const queue = run?.queue ?? [];

  return (
    <header className="room-header">
      <div className="rh-top">
        <button className="icon-btn sidebar-toggle" onClick={onToggleSidebar} title="사이드바" aria-label="사이드바 열기/닫기">
          <Icon name="sidebar" size={18} />
        </button>
        <div className="rh-title">
          <h1 title={room.name}>{room.name}</h1>
          {room.topic && <p className="rh-topic" title={room.topic}>{room.topic}</p>}
        </div>
        {room.github && (
          <a
            className={cx('gh-chip', room.github.error && 'err')}
            href={room.github.url}
            target="_blank"
            rel="noopener noreferrer"
            title={room.github.error ? `GitHub 동기화 오류: ${room.github.error}` : `GitHub 이슈 열기 (${room.github.repo}#${room.github.issueNumber})`}
          >
            <GithubMark size={13} />#{room.github.issueNumber}
          </a>
        )}
        <div className="rh-avatars" aria-label="참여 AI">
          {room.agentIds.slice(0, 6).map((id) => {
            const a = get(id);
            return (
              <span key={id} className={cx('rh-av', a?.kind === 'guest' && 'guest')}>
                <Avatar
                  agent={a}
                  id={id}
                  size={28}
                  ring
                  title={`${agentName(agents, id.toLowerCase()) || id} (@${id})${a?.kind === 'guest' ? ` · 게스트: ${GUEST_TIP}` : ''}`}
                />
              </span>
            );
          })}
          {room.agentIds.length > 6 && <span className="avatar more">+{room.agentIds.length - 6}</span>}
        </div>
        <div className="mode-switch" role="radiogroup" aria-label="응답 모드">
          {(['manual', 'auto'] as const).map((m) => (
            <button
              key={m}
              role="radio"
              aria-checked={room.mode === m}
              className={cx(room.mode === m && 'on')}
              onClick={() => void setMode(m)}
              disabled={busy === 'mode'}
              title={MODE_HELP[m]}
            >
              {m === 'manual' ? '수동' : '자동'}
            </button>
          ))}
        </div>
        <button className="icon-btn" onClick={() => onEdit()} title="방 설정" aria-label="방 설정">
          <Icon name="settings" size={18} />
        </button>
      </div>
      <div className="rh-bottom">
        <span className="mode-help">
          <Icon name={room.mode === 'auto' ? 'bolt' : 'at'} size={13} />
          {MODE_HELP[room.mode]}
          {room.mode === 'auto' && <span className="muted"> · 최대 {room.maxAutoTurns}턴</span>}
          {room.devMode && (
            <span className="tag warn" title={room.devRepo ? `개발 모드: AI들이 ${room.devRepo} 저장소에서 파일을 고치고 명령을 실행합니다` : '개발 모드: AI들이 이 방의 작업 폴더에서 파일을 고치고 명령을 실행합니다'}>
              개발 모드{room.devRepo ? ` · ${room.devRepo}` : ''}
            </span>
          )}
        </span>
        <div className="run-area">
          {running ? (
            <>
              <span className="run-indicator">
                <span className="pulse" style={{ ['--ac' as string]: get(run.activeAgentId ?? '')?.color ?? 'var(--accent)' }} />
                {run.activeAgentId ? (
                  <>
                    <b>{agentName(agents, run.activeAgentId.toLowerCase()) || run.activeAgentId}</b> 응답 중…
                  </>
                ) : (
                  '준비 중…'
                )}
                <span className="turns">
                  {run.turnsUsed}/{run.maxTurns}턴
                </span>
              </span>
              {queue.length > 0 && (
                <span className="queue" title={`대기: ${queue.map((q) => agentName(agents, q.toLowerCase()) || q).join(', ')}`}>
                  대기
                  {queue.slice(0, 4).map((q, i) => (
                    <Avatar key={`${q}-${i}`} agent={get(q)} id={q} size={18} />
                  ))}
                  {queue.length > 4 && <span className="muted">+{queue.length - 4}</span>}
                </span>
              )}
              <button className="btn danger sm" onClick={() => void act('stop')} disabled={busy === 'stop'}>
                {busy === 'stop' ? <Spinner size={12} /> : <Icon name="stop" size={12} />} 중지
              </button>
            </>
          ) : (
            room.mode === 'auto' && (
              <button
                className="btn soft sm"
                onClick={() => void act('continue')}
                disabled={busy === 'continue' || room.agentIds.length === 0}
                title="턴 카운터를 초기화하고 토론을 이어갑니다"
              >
                {busy === 'continue' ? <Spinner size={12} /> : <Icon name="play" size={12} />} 이어서 토론
              </button>
            )
          )}
        </div>
      </div>
    </header>
  );
}
