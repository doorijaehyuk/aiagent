import { useEffect, useState } from 'react';
import type { AgentInfo, VersionInfo } from '../../../shared/protocol';
import { api, errorText } from '../lib/api';
import { useStore, type ThemePref } from '../lib/store';
import { cx, GUEST_TIP } from '../lib/util';
import { Avatar, GithubMark, Icon, KindBadge, Spinner, Switch } from './ui';
import { SetupButton, SetupStatusLine } from './Setup';
import { setupView } from '../lib/setup';

const THEME_NEXT: Record<ThemePref, ThemePref> = { system: 'light', light: 'dark', dark: 'system' };
const THEME_LABEL: Record<ThemePref, string> = { system: '시스템 테마', light: '라이트 테마', dark: '다크 테마' };
const THEME_ICON: Record<ThemePref, string> = { system: 'monitor', light: 'sun', dark: 'moon' };

export function Sidebar({
  onNewRoom,
  onOpenAgent,
  onPicked,
}: {
  onNewRoom: () => void;
  onOpenAgent: (id: string) => void;
  /** 좁은 화면에서 방을 고른 뒤 사이드바 닫기 */
  onPicked: () => void;
}) {
  const rooms = useStore((s) => s.rooms);
  const selected = useStore((s) => s.selectedRoomId);
  const unread = useStore((s) => s.unread);
  const runStates = useStore((s) => s.runStates);
  const selectRoom = useStore((s) => s.selectRoom);
  const themePref = useStore((s) => s.themePref);
  const setThemePref = useStore((s) => s.setThemePref);

  return (
    <aside className="sidebar">
      <div className="sb-brand">
        <span className="logo">
          <Icon name="chat" size={16} />
        </span>
        <span className="brand-name">AI 라운지</span>
        <button
          className="icon-btn"
          onClick={() => setThemePref(THEME_NEXT[themePref])}
          title={`${THEME_LABEL[themePref]} (클릭하여 변경)`}
          aria-label={THEME_LABEL[themePref]}
        >
          <Icon name={THEME_ICON[themePref]} size={16} />
        </button>
      </div>

      <button className="btn primary new-room" onClick={onNewRoom}>
        <Icon name="plus" size={15} /> 새 채팅방
      </button>

      <div className="sb-section-title">채팅방</div>
      <nav className="room-list">
        {rooms.length === 0 && <div className="sb-empty">아직 채팅방이 없습니다.</div>}
        {rooms.map((r) => {
          const n = unread[r.id] ?? 0;
          const running = runStates[r.id]?.running;
          return (
            <button
              key={r.id}
              className={cx('room-item', r.id === selected && 'active', n > 0 && 'has-unread')}
              onClick={() => {
                selectRoom(r.id);
                onPicked();
              }}
              title={r.topic || r.name}
            >
              <span className="room-hash">{r.mode === 'auto' ? <Icon name="bolt" size={14} /> : '#'}</span>
              <span className="room-name">{r.name}</span>
              {r.github && (
                <span className={cx('room-gh', r.github.error && 'err')} title={r.github.error ? `GitHub 동기화 오류: ${r.github.error}` : `GitHub 연동: ${r.github.repo}#${r.github.issueNumber}`}>
                  <GithubMark size={12} />
                </span>
              )}
              {running && <span className="room-running" title="응답 중" />}
              {n > 0 && <span className="unread">{n > 99 ? '99+' : n}</span>}
            </button>
          );
        })}
      </nav>

      <AgentRoster onOpenAgent={onOpenAgent} />
      <VersionLine />
    </aside>
  );
}

function AgentRoster({ onOpenAgent }: { onOpenAgent: (id: string) => void }) {
  const agents = useStore((s) => s.agents);
  const toast = useStore((s) => s.toast);
  const upsertAgent = useStore((s) => s.upsertAgent);
  const setAgents = useStore((s) => s.setAgents);
  const [refreshing, setRefreshing] = useState(false);
  const availableCount = agents.filter((a) => a.available).length;

  const toggle = async (a: AgentInfo, enabled: boolean) => {
    upsertAgent({ ...a, enabled }); // 낙관적 반영
    try {
      upsertAgent(await api.updateAgent(a.id, { enabled }));
    } catch (e) {
      upsertAgent(a);
      toast(`변경 실패: ${errorText(e)}`);
    }
  };

  const refresh = async () => {
    setRefreshing(true);
    try {
      setAgents(await api.refreshAgents());
    } catch (e) {
      toast(`확인 실패: ${errorText(e)}`);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="roster">
      <div className="sb-section-title with-action">
        <span>
          에이전트 <span className="count">{availableCount}/{agents.length}</span>
        </span>
        <button className="icon-btn sm" onClick={() => void refresh()} title="가용성 다시 확인" aria-label="가용성 다시 확인" disabled={refreshing}>
          {refreshing ? <Spinner size={12} /> : <Icon name="refresh" size={13} />}
        </button>
      </div>
      {agents.length > 0 && availableCount === 0 && (
        <div className="sb-empty warn">
          사용 가능한 에이전트가 없습니다. CLI 설치나 API 키를 확인한 뒤 <b>가용성 다시 확인</b>을 눌러 주세요.
        </div>
      )}
      {agents.length === 0 && <div className="sb-empty">등록된 에이전트가 없습니다.</div>}
      <ul className="agent-list">
        {agents.map((a) => (
          <li
            key={a.id}
            className={cx('agent-item', !a.available && 'unavailable', !a.enabled && 'disabled')}
            onClick={() => onOpenAgent(a.id)}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpenAgent(a.id);
              }
            }}
            title={`${a.name} 설정`}
          >
            <Avatar agent={a} size={26} />
            <div className="agent-text">
              <div className="agent-line">
                <span className="agent-name">{a.name}</span>
                <KindBadge kind={a.kind} />
              </div>
              {a.setup ? (
                <div className="agent-state setup">
                  <SetupStatusLine agent={a} />
                </div>
              ) : (
                <div
                  className={cx('agent-state', a.available ? 'ok' : 'bad')}
                  title={
                    !a.available
                      ? a.unavailableReason || '사용 불가'
                      : a.kind === 'guest'
                        ? GUEST_TIP
                        : `${a.provider}${a.model ? ` · ${a.model}` : ''}`
                  }
                >
                  <span className="state-dot" />
                  {a.available ? (a.enabled ? (a.kind === 'guest' ? 'GitHub로 참여' : '사용 가능') : '꺼짐') : '사용 불가'}
                  <span className="provider">· {a.provider}</span>
                </div>
              )}
            </div>
            {(() => {
              const act = setupView(a)?.action;
              return act ? <SetupButton agent={a} kind={act} /> : null;
            })()}
            <Switch small checked={a.enabled} onChange={(v) => void toggle(a, v)} label={a.enabled ? `${a.name} 끄기` : `${a.name} 켜기`} />
          </li>
        ))}
      </ul>
    </div>
  );
}

const short = (sha: string) => sha.slice(0, 7);

/** 돌고 있는 커밋과 최근 배포 실패 여부. 배포가 반영됐는지 화면에서 바로 확인하는 용도. */
function VersionLine() {
  const [v, setV] = useState<VersionInfo | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .version()
        .then((x) => alive && setV(x))
        .catch(() => {});
    void load();
    const t = setInterval(() => void load(), 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  if (!v?.commit && !v?.lastDeploy) return null;
  const d = v.lastDeploy;
  // 실패한 커밋이 지금 돌고 있는 커밋과 같으면(이후 수동으로 다시 띄운 경우) 경고하지 않는다
  const failed = d?.state === 'failed' && d.commit !== v.commit ? d : null;
  const started = new Date(v.startedAt).toLocaleString();
  return (
    <div className={cx('sb-version', failed && 'failed')}>
      {v.commit && (
        <span title={`서버 시작: ${started}\n커밋: ${v.commit}`}>
          버전 <code>{short(v.commit)}</code>
        </span>
      )}
      {failed && (
        <span
          className="deploy-fail"
          title={`${new Date(failed.at).toLocaleString()}\n단계: ${failed.step ?? '알 수 없음'}\n${failed.message ?? ''}`}
        >
          배포 실패 <code>{short(failed.commit)}</code>
          {failed.step ? ` · ${failed.step}` : ''}
        </span>
      )}
    </div>
  );
}
