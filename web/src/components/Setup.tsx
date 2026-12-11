import { useEffect, useRef, useState } from 'react';
import type { AgentInfo } from '../../../shared/protocol';
import { entryRunning, needsLoginAfter, setupView, useSetup, type SetupEntry, type SetupKind } from '../lib/setup';
import { useStore } from '../lib/store';
import { cx } from '../lib/util';
import { Avatar, Icon, Spinner } from './ui';

const KIND_LABEL: Record<SetupKind, string> = { login: '로그인', install: '설치', relogin: '다시 로그인' };

/** 로그인/설치 버튼. 진행 중이면 해당 패널을 다시 보여 준다. 클릭이 부모(로스터 항목)로 전파되지 않는다. */
export function SetupButton({
  agent,
  kind,
  size = 'xs',
  variant = 'soft',
}: {
  agent: AgentInfo;
  kind: SetupKind;
  size?: 'xs' | 'sm';
  variant?: 'soft' | 'ghost' | 'primary';
}) {
  const start = useSetup((s) => s.start);
  const launching = useSetup((s) => !!s.launching[agent.id]);
  const running = useSetup((s) => entryRunning(s.entries[agent.id]));
  return (
    <button
      type="button"
      className={cx('btn', variant, size, 'setup-btn')}
      disabled={launching}
      title={
        running
          ? `${KIND_LABEL[kind]} 진행 중 — 클릭하면 진행 상황을 보여 줍니다`
          : kind === 'install'
            ? `${agent.name} CLI 공식 설치를 백그라운드로 실행합니다`
            : `${agent.name} 공식 로그인 페이지를 기본 웹 브라우저로 엽니다`
      }
      onClick={(e) => {
        e.stopPropagation();
        void start(agent, kind);
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {(launching || running) && <Spinner size={10} />}
      {running ? '진행 중' : KIND_LABEL[kind]}
    </button>
  );
}

export function SetupStatusLine({ agent }: { agent: AgentInfo }) {
  const v = setupView(agent);
  if (!v) return null;
  return (
    <span className={cx('setup-line', v.tone)} title={v.title}>
      <span className="state-dot" />
      <span className="setup-label">{v.label}</span>
    </span>
  );
}

function useCopy(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  return [
    copied,
    (text: string) => {
      void navigator.clipboard?.writeText(text).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      });
    },
  ];
}

export function CommandBox({ label, command }: { label: string; command: string }) {
  const [copied, copy] = useCopy();
  return (
    <div className="cmd-box">
      <span className="cmd-label">{label}</span>
      <code>{command}</code>
      <button type="button" className="icon-btn sm" title="복사" aria-label="명령 복사" onClick={() => copy(command)}>
        <Icon name={copied ? 'check' : 'copy'} size={13} />
      </button>
    </div>
  );
}

export function ManualCommands({ agent, open, summary }: { agent: AgentInfo; open?: boolean; summary?: string }) {
  const s = agent.setup;
  if (!s || (!s.loginCommand && !s.installCommand)) return null;
  return (
    <details className="manual-cmd" open={open}>
      <summary>{summary ?? '직접 실행할 명령'}</summary>
      {!s.installed && s.installCommand && <CommandBox label="설치" command={s.installCommand} />}
      {s.loginCommand && <CommandBox label="로그인" command={s.loginCommand} />}
      {s.installed && s.installCommand && <CommandBox label="설치" command={s.installCommand} />}
      <p className="hint">PowerShell 등 터미널에 붙여 넣어 실행한 뒤 “다시 확인”을 누르세요.</p>
    </details>
  );
}

export const CREDENTIAL_NOTE =
  '계정과 비밀번호는 제공자의 공식 로그인 페이지에서만 입력하세요. 이 대시보드는 비밀번호, API 키, 인증 코드를 묻지 않습니다.';

function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}분 ${String(s % 60).padStart(2, '0')}초` : `${s}초`;
}

function Elapsed({ since, until }: { since: number; until?: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (until) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [until]);
  return <span className="sp-elapsed">{fmtElapsed((until ?? now) - since)}</span>;
}

function isHttps(url: string | undefined): url is string {
  if (!url) return false;
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

function LogBox({ log, open }: { log: string; open: boolean }) {
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [log, open]);
  return (
    <details className="sp-log" open={open}>
      <summary>진행 기록{log ? '' : ' (아직 없음)'}</summary>
      <pre ref={ref}>{log || '…'}</pre>
    </details>
  );
}

function UrlFallback({ url }: { url: string }) {
  const [copied, copy] = useCopy();
  return (
    <div className="sp-url">
      <div className="sp-url-label">브라우저가 저절로 열리지 않았다면:</div>
      <div className="sp-url-row">
        <a className="btn primary sm" href={url} target="_blank" rel="noopener noreferrer">
          로그인 페이지 열기
        </a>
        <button type="button" className="btn ghost sm" onClick={() => copy(url)}>
          <Icon name={copied ? 'check' : 'copy'} size={12} /> {copied ? '복사됨' : '주소 복사'}
        </button>
      </div>
    </div>
  );
}

function BackgroundBody({ e, a }: { e: SetupEntry; a: AgentInfo }) {
  const job = e.job!;
  const start = useSetup((s) => s.start);
  const cancel = useSetup((s) => s.cancel);
  const [cancelling, setCancelling] = useState(false);
  const isLogin = job.kind === 'login';

  if (job.state === 'running') {
    return (
      <>
        <p className="sp-headline">{job.message || (isLogin ? '로그인을 준비하는 중…' : '설치하는 중…')}</p>
        {isLogin && <p className="sp-line">기본 웹 브라우저에 로그인 페이지가 열립니다. 거기서 로그인하면 자동으로 완료됩니다.</p>}
        <div className="sp-wait">
          <Spinner size={12} /> {isLogin ? '브라우저에서 로그인을 마치기를 기다리는 중…' : '설치 진행 중…'}
          <Elapsed since={job.startedAt} />
        </div>
        {isLogin && isHttps(job.url) && <UrlFallback url={job.url} />}
        <LogBox log={job.log} open={!isLogin} />
        <div className="sp-actions">
          <button
            className="btn ghost xs"
            disabled={cancelling}
            onClick={() => {
              setCancelling(true);
              void cancel(a.id).finally(() => setCancelling(false));
            }}
          >
            {cancelling && <Spinner size={10} />} 취소
          </button>
        </div>
      </>
    );
  }

  if (job.state === 'succeeded') {
    const chainLogin = needsLoginAfter(e);
    return (
      <>
        <div className="sp-result ok">
          <Icon name="check" size={14} /> {isLogin ? '로그인 완료' : '설치 완료'}
          <Elapsed since={job.startedAt} until={job.finishedAt ?? job.startedAt} />
        </div>
        {job.message && <p className="sp-line">{job.message}</p>}
        {chainLogin ? (
          <div className="sp-actions">
            <span className="sp-line grow">이제 로그인하면 사용할 수 있습니다.</span>
            <button className="btn primary xs" onClick={() => void start(a, 'login')}>
              로그인
            </button>
          </div>
        ) : (
          <p className="sp-line muted">{a.name}을(를) 이제 사용할 수 있습니다.</p>
        )}
      </>
    );
  }

  // failed
  return (
    <>
      <div className="sp-result bad">
        <Icon name="x" size={14} /> {isLogin ? '로그인 실패' : '설치 실패'}
      </div>
      <p className="sp-headline bad">{job.message}</p>
      <LogBox log={job.log} open />
      <div className="sp-actions">
        <button className="btn ghost xs" onClick={() => void start(a, e.kind === 'relogin' ? 'relogin' : job.kind, 'terminal')}>
          터미널 창으로 진행
        </button>
        <button className="btn primary xs" onClick={() => void start(a, e.kind === 'relogin' ? 'relogin' : job.kind)}>
          <Icon name="refresh" size={12} /> 다시 시도
        </button>
      </div>
    </>
  );
}

function TerminalBody({ e, a }: { e: SetupEntry; a: AgentInfo }) {
  const recheck = useSetup((s) => s.recheck);
  const rechecking = useSetup((s) => s.rechecking);
  const dismiss = useSetup((s) => s.dismiss);
  const what = e.kind === 'install' ? '설치' : '로그인';
  return (
    <>
      <p className={cx('sp-headline', !e.started && 'warn')}>{e.message}</p>
      {e.started && (
        <p className="sp-line">
          새 <b>검은색 터미널 창</b>이 열렸을 거예요. 다른 창 뒤에 숨어 있을 수 있으니 작업 표시줄을 확인하고, 그 창의 안내를 따라 {what}을(를) 마치세요.
        </p>
      )}
      {e.waitStatus === 'waiting' ? (
        <div className="sp-wait">
          <Spinner size={12} /> {what} 완료를 확인하는 중… <Elapsed since={e.startedAt} />
        </div>
      ) : (
        <div className="sp-wait muted">
          {e.started ? '자동 확인을 멈췄습니다. 끝냈다면 “다시 확인”을 누르세요.' : '창을 열지 못했습니다. 아래 명령을 직접 실행해 주세요.'}
        </div>
      )}
      <ManualCommands agent={a} open summary="창이 안 보이면 직접 실행할 명령" />
      <div className="sp-actions">
        <button className="btn ghost xs" onClick={() => dismiss(a.id)}>
          닫기
        </button>
        <button className="btn primary xs" onClick={() => void recheck()} disabled={rechecking}>
          {rechecking ? <Spinner size={10} /> : <Icon name="refresh" size={12} />} 다시 확인
        </button>
      </div>
    </>
  );
}

/** 로그인/설치 진행 패널 (화면 오른쪽 아래, 에이전트별) */
export function SetupPanels() {
  const entries = useSetup((s) => s.entries);
  const agents = useStore((s) => s.agents);
  const list = Object.values(entries).filter((e) => !e.hidden);
  if (list.length === 0) return null;
  return (
    <div className="setup-panels">
      {list.map((e) => {
        const a = agents.find((x) => x.id === e.agentId);
        if (!a) return null;
        return <SetupPanel key={e.agentId} e={e} a={a} />;
      })}
    </div>
  );
}

function SetupPanel({ e, a }: { e: SetupEntry; a: AgentInfo }) {
  const dismiss = useSetup((s) => s.dismiss);
  const hide = useSetup((s) => s.hide);
  const ref = useRef<HTMLDivElement>(null);
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    if (!e.flashAt) return;
    ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    setFlash(true);
    const t = setTimeout(() => setFlash(false), 1200);
    return () => clearTimeout(t);
  }, [e.flashAt]);
  const running = entryRunning(e);
  const state = e.mode === 'background' ? e.job?.state : undefined;
  return (
    <div
      ref={ref}
      className={cx('setup-panel', flash && 'flash', state === 'succeeded' && 'is-ok', state === 'failed' && 'is-bad')}
      role="status"
      data-agent={a.id}
    >
      <div className="sp-head">
        <Avatar agent={a} size={22} />
        <b>
          {a.name} {KIND_LABEL[e.kind]}
        </b>
        {e.mode === 'terminal' && <span className="tag muted">터미널 창</span>}
        <span className="spacer" />
        <button
          className="icon-btn sm"
          onClick={() => (running && e.mode === 'background' ? hide(a.id) : dismiss(a.id))}
          title={running && e.mode === 'background' ? '숨기기 (작업은 계속됩니다)' : '닫기'}
          aria-label="닫기"
        >
          <Icon name="x" size={13} />
        </button>
      </div>
      {e.mode === 'background' && e.job ? <BackgroundBody e={e} a={a} /> : <TerminalBody e={e} a={a} />}
      {state !== 'succeeded' && (
        <p className="sp-note">
          <Icon name="check" size={12} /> {CREDENTIAL_NOTE}
        </p>
      )}
    </div>
  );
}

/** 방 안 안내: 이 방의 CLI 에이전트가 설치/로그인이 필요할 때 */
export function RoomSetupNotices({ agents }: { agents: AgentInfo[] }) {
  const needs = agents.filter((a) => a.enabled && setupView(a)?.blocked);
  if (needs.length === 0) return null;
  return (
    <>
      {needs.map((a) => {
        const v = setupView(a)!;
        return (
          <div key={a.id} className="room-notice" style={{ ['--ac' as string]: a.color }}>
            <Avatar agent={a} size={18} />
            <span>
              <b>{a.name}</b> {v.label} — {v.action ? `${v.action === 'install' ? '설치' : '로그인'}해야 이 방에서 응답할 수 있습니다.` : v.title}
            </span>
            {v.action && <SetupButton agent={a} kind={v.action} />}
          </div>
        );
      })}
    </>
  );
}
