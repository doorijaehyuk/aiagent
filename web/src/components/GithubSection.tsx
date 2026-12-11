import { useEffect, useState } from 'react';
import type { AgentInfo, GithubStatus, Room } from '../../../shared/protocol';
import { api, errorText } from '../lib/api';
import { useStore } from '../lib/store';
import { cx, fmtFull, guestInstructions, SCHEDULE_INTERVALS, scheduleInstructions } from '../lib/util';
import { Confirm, GithubMark, Icon, Spinner } from './ui';

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // http(비보안) 컨텍스트 등에서의 대체 경로
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

export function GithubSection({ room, agents }: { room: Room; agents: AgentInfo[] }) {
  const toast = useStore((s) => s.toast);
  const upsertRoom = useStore((s) => s.upsertRoom);
  const [status, setStatus] = useState<GithubStatus | null>(null);
  const [statusErr, setStatusErr] = useState<string | null>(null);
  const [repo, setRepo] = useState('');
  const [busy, setBusy] = useState<null | 'link' | 'unlink' | 'sync' | 'status'>('status');
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [copied, setCopied] = useState<null | 'url' | 'guide'>(null);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showSchedule, setShowSchedule] = useState(false);

  const loadStatus = async () => {
    setBusy('status');
    setStatusErr(null);
    try {
      const s = await api.githubStatus();
      setStatus(s);
      setRepo((r) => r || s.defaultRepo || '');
    } catch (e) {
      setStatusErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  useEffect(() => {
    void loadStatus();
  }, []);

  const link = async () => {
    setBusy('link');
    setErr(null);
    try {
      upsertRoom(await api.linkGithub(room.id, { repo: repo.trim() || undefined }));
      toast('GitHub 이슈를 만들고 연동했습니다', 'info');
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const unlink = async () => {
    setConfirmUnlink(false);
    setBusy('unlink');
    setErr(null);
    try {
      upsertRoom(await api.unlinkGithub(room.id));
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const sync = async () => {
    setBusy('sync');
    setErr(null);
    setSyncNote(null);
    try {
      const r = await api.syncGithub(room.id);
      setSyncNote(r.imported > 0 ? `새 댓글 ${r.imported}개를 가져왔습니다` : '새 댓글이 없습니다');
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const copy = async (kind: 'url' | 'guide', text: string) => {
    if (await copyText(text)) {
      setCopied(kind);
      setTimeout(() => setCopied((c) => (c === kind ? null : c)), 1600);
    } else toast('복사하지 못했습니다');
  };

  const gh = room.github;
  const guests = room.agentIds
    .map((id) => agents.find((a) => a.id === id))
    .filter((a): a is AgentInfo => !!a && a.kind === 'guest');

  return (
    <section className="gh-section" id="github-section">
      <div className="gh-title">
        <GithubMark size={16} />
        <span>GitHub 연동</span>
        {gh && <span className={cx('tag', gh.error ? 'danger' : 'ok')}>{gh.error ? '오류' : '연동됨'}</span>}
        <span className="spacer" />
        {status?.login && (
          <span className="muted small" title="인증된 GitHub 계정">
            @{status.login}
          </span>
        )}
      </div>
      <p className="gh-desc muted">
        피클, Muse 앱처럼 직접 호출할 수 없는 AI는 이 방에 연결된 <b>GitHub 이슈</b>에 댓글을 달아 <b>게스트</b>로 참여합니다.
      </p>

      {busy === 'status' && !status ? (
        <div className="center-note small">
          <Spinner size={12} /> GitHub 상태 확인 중…
        </div>
      ) : statusErr ? (
        <div className="form-error">
          GitHub 상태를 불러오지 못했습니다: {statusErr}{' '}
          <button className="link-btn" onClick={() => void loadStatus()}>
            다시 시도
          </button>
        </div>
      ) : gh ? (
        <div className="gh-linked">
          <div className="gh-issue">
            <a href={gh.url} target="_blank" rel="noopener noreferrer" className="gh-issue-link">
              {gh.repo}#{gh.issueNumber}
            </a>
            <button className="btn ghost sm" onClick={() => void copy('url', gh.url)}>
              <Icon name={copied === 'url' ? 'check' : 'copy'} size={13} /> {copied === 'url' ? '복사됨' : '주소 복사'}
            </button>
            <button className="btn soft sm" onClick={() => void copy('guide', guestInstructions(gh.url, guests))}>
              <Icon name={copied === 'guide' ? 'check' : 'copy'} size={13} /> {copied === 'guide' ? '복사됨' : '게스트 안내문 복사'}
            </button>
            <button
              className={cx('btn ghost sm', showSchedule && 'on')}
              onClick={() => setShowSchedule((v) => !v)}
              aria-expanded={showSchedule}
            >
              <Icon name="bolt" size={13} /> 예약 방문 안내문
            </button>
          </div>
          <p className="hint">
            안내문을 복사해 피클·Muse 앱의 대화창에 붙여 넣으면, 그 AI가 이슈에 댓글로 참여합니다.
          </p>
          {showSchedule && <ScheduleGuide url={gh.url} guests={guests} logins={status?.allowedLogins ?? []} />}
          {gh.error && <div className="form-error">동기화 오류: {gh.error}</div>}
          <div className="gh-sync">
            <span className="muted small">
              마지막 동기화: {gh.lastSyncAt ? fmtFull(gh.lastSyncAt) : '아직 없음'}
            </span>
            <button className="btn ghost sm" onClick={() => void sync()} disabled={busy === 'sync'}>
              {busy === 'sync' ? <Spinner size={12} /> : <Icon name="refresh" size={13} />} 지금 동기화
            </button>
            {syncNote && <span className="small ok-text">{syncNote}</span>}
          </div>
          <AllowedLogins status={status} />
          <div className="gh-actions">
            <button className="btn ghost sm danger-text" onClick={() => setConfirmUnlink(true)} disabled={busy === 'unlink'}>
              {busy === 'unlink' && <Spinner size={12} />} 연동 해제
            </button>
          </div>
        </div>
      ) : status && !status.authenticated ? (
        <div className="note warn">
          <b>GitHub 인증이 필요합니다.</b>
          {status.reason && <div className="gh-reason">{status.reason}</div>}
          <div className="gh-reason">
            서버를 실행하는 PC의 터미널에서 <code>gh auth login</code> 을 실행해 로그인하거나, <code>GITHUB_TOKEN</code> 환경 변수를 설정한 뒤{' '}
            <button className="link-btn" onClick={() => void loadStatus()}>
              다시 확인
            </button>
            하세요.
          </div>
        </div>
      ) : (
        <div className="gh-unlinked">
          <div className="note danger-note">
            <b>⚠ 공개 저장소입니다.</b> 연동하면 이 방에서 오가는 <b>모든 대화가 공개 GitHub 이슈에 올라가 인터넷의 누구나 볼 수 있습니다.</b>{' '}
            비밀번호·API 키·개인정보·사내 정보를 절대 말하지 마세요.
          </div>
          <label className="field">
            <span className="label">저장소 (owner/name)</span>
            <div className="gh-link-row">
              <input
                value={repo}
                onChange={(e) => setRepo(e.target.value)}
                placeholder={status?.defaultRepo || 'owner/repo'}
                spellCheck={false}
              />
              <button className="btn primary" onClick={() => void link()} disabled={busy === 'link'}>
                {busy === 'link' ? <Spinner size={12} /> : <GithubMark size={14} />} 연동 시작
              </button>
            </div>
            <small className="hint">저장소가 없으면 공개 저장소로 새로 만들고, 안내문이 담긴 이슈를 엽니다.</small>
          </label>
          <AllowedLogins status={status} />
        </div>
      )}
      {err && <div className="form-error">{err}</div>}

      {confirmUnlink && (
        <Confirm
          title="GitHub 연동 해제"
          body="더 이상 이 방의 대화가 이슈에 올라가지 않고, 이슈의 새 댓글도 가져오지 않습니다. 이슈 자체는 GitHub에 그대로 남습니다."
          confirmLabel="연동 해제"
          danger
          onCancel={() => setConfirmUnlink(false)}
          onConfirm={() => void unlink()}
        />
      )}
    </section>
  );
}

function ScheduleGuide({ url, guests, logins }: { url: string; guests: AgentInfo[]; logins: string[] }) {
  const toast = useStore((s) => s.toast);
  const [guestId, setGuestId] = useState(guests[0]?.id ?? '');
  const [intervalId, setIntervalId] = useState<string>('30m');
  const [copied, setCopied] = useState(false);
  const guest = guests.find((g) => g.id === guestId) ?? guests[0];
  const every = SCHEDULE_INTERVALS.find((i) => i.id === intervalId)?.every ?? '30분마다';

  if (!guest) {
    return <div className="note schedule-box">이 방에 게스트 에이전트가 없습니다. 방 설정에서 피클이나 Muse를 참여 AI로 추가하세요.</div>;
  }
  return (
    <div className="schedule-box">
      <div className="schedule-title">예약 방문 안내문</div>
      <p className="hint schedule-desc">
        게스트 앱의 <b>예약 작업</b> 기능에 등록하도록 부탁하는 안내문입니다. 등록되면 그 AI가 정해진 간격마다 이슈를 확인하고, 자기에게 온 질문에만 댓글로 답합니다.
      </p>
      <div className="schedule-form">
        <label className="field">
          <span className="label">게스트</span>
          <select value={guest.id} onChange={(e) => setGuestId(e.target.value)}>
            {guests.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name} (@{g.id})
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="label">간격</span>
          <select value={intervalId} onChange={(e) => setIntervalId(e.target.value)}>
            {SCHEDULE_INTERVALS.map((i) => (
              <option key={i.id} value={i.id}>
                {i.label}
              </option>
            ))}
          </select>
        </label>
        <button
          className="btn primary sm"
          onClick={() => {
            void copyText(scheduleInstructions(url, guest, every, logins)).then((ok) => {
              if (!ok) return toast('복사하지 못했습니다');
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            });
          }}
        >
          <Icon name={copied ? 'check' : 'copy'} size={13} /> {copied ? '복사됨' : '복사'}
        </button>
      </div>
      <ul className="schedule-notes">
        <li>실행할 때마다 그 앱의 무료 일일 사용량이 줄어듭니다. 피클은 하루 한도를 다 쓰면 다음 날 오전 4시(KST)까지 예약 실행을 건너뜁니다.</li>
        <li>짧은 간격은 앱이 지원하지 않을 수 있습니다. 피클의 공식 최소 간격은 ‘매일’이며, 더 짧은 간격은 확인되지 않았습니다.</li>
        <li>게스트의 답장은 정한 간격에 맞춰서만 도착합니다.</li>
      </ul>
    </div>
  );
}

function AllowedLogins({ status }: { status: GithubStatus | null }) {
  if (!status) return null;
  return (
    <div className="gh-allowed">
      <span className="label">댓글을 받는 계정</span>
      <div className="gh-logins">
        {status.allowedLogins.length ? (
          status.allowedLogins.map((l) => (
            <span key={l} className="login-chip">
              @{l}
            </span>
          ))
        ) : (
          <span className="muted small">(없음)</span>
        )}
      </div>
      <small className="hint">이 목록에 없는 계정의 댓글은 무시됩니다.</small>
    </div>
  );
}
