/**
 * 백그라운드(창 없는) 로그인/설치 작업 관리. 에이전트당 동시에 1개.
 * 어댑터의 runLogin/runInstall 을 호출하고, 진행 상황을 SetupJob 으로 모아 `agent.setup` 이벤트로 보낸다.
 */
import type { ServerEvent, SetupJob } from '../../shared/protocol';
import type { SetupOutcome, SetupUpdate } from './adapters/types';
import type { AgentRegistry } from './agents';
import { HttpError } from './routes';

const JOB_TIMEOUT_MS = Number(process.env.SETUP_JOB_TIMEOUT_MS) || 11 * 60_000;
const KEEP_FINISHED_MS = Number(process.env.SETUP_JOB_KEEP_MS) || 30 * 60_000;
const EMIT_INTERVAL_MS = 500; // 최대 초당 2회
const LOG_MAX = 2000;

type Kind = 'login' | 'install';

/* ---------------- 출력 정리 ---------------- */

// CSI / OSC / 단일 ESC 시퀀스
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|\x9b[0-?]*[ -/]*[@-~]/g;
const KNOWN_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[abprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_.-]{10,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;
const BEARER_RE = /\b(Bearer|token|(?:api[_-]?)?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password|passwd|credential)(\s*[:=]\s*|\s+)("?)[^\s"']{6,}\3/gi;
// 길고 영문+숫자가 섞인 덩어리 (URL 경로/파일 경로는 '/' 가 있어 제외됨)
const LONG_BLOB_RE = /[A-Za-z0-9_\-+=.]{32,}/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '').replace(/\r(?!\n)/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

export function redactSecrets(s: string): string {
  return s
    .replace(KNOWN_TOKEN_RE, '[가림]')
    .replace(BEARER_RE, (_m, k: string, sep: string) => `${k}${sep}[가림]`)
    .replace(LONG_BLOB_RE, (m) => (/[A-Za-z]/.test(m) && /\d/.test(m) ? '[가림]' : m));
}

const clean = (s: string) => redactSecrets(stripAnsi(s));

function httpsUrl(u: unknown): string | undefined {
  if (typeof u !== 'string') return undefined;
  try {
    const url = new URL(u.trim());
    return url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/* ---------------- 작업 관리 ---------------- */

interface Entry {
  job: SetupJob;
  ac: AbortController;
  timeout?: NodeJS.Timeout;
  emitTimer?: NodeJS.Timeout;
  lastEmit: number;
  expire?: NodeJS.Timeout;
}

export class SetupJobs {
  private entries = new Map<string, Entry>();

  constructor(
    private agents: AgentRegistry,
    private emit: (ev: ServerEvent) => void,
  ) {}

  get(agentId: string): SetupJob | null {
    const e = this.entries.get(agentId);
    return e ? { ...e.job } : null;
  }

  running(): SetupJob[] {
    return [...this.entries.values()].filter((e) => e.job.state === 'running').map((e) => ({ ...e.job }));
  }

  /** 작업 시작. 이미 진행 중이면 409, 어댑터가 지원하지 않으면 400. */
  start(agentId: string, kind: Kind): SetupJob {
    const adapter = this.agents.adapter(agentId);
    if (!adapter) throw new HttpError(404, `에이전트를 찾을 수 없습니다: ${agentId}`);
    const name = this.agents.info(agentId)?.name ?? agentId;
    const label = kind === 'login' ? '로그인' : '설치';
    const prev = this.entries.get(agentId);
    if (prev?.job.state === 'running')
      throw new HttpError(409, `${name}의 ${prev.job.kind === 'login' ? '로그인' : '설치'} 작업이 이미 진행 중입니다.`);
    const fn = kind === 'login' ? adapter.runLogin : adapter.runInstall;
    if (typeof fn !== 'function')
      throw new HttpError(400, `${name}은(는) 창 없는 ${label}를 지원하지 않습니다. 터미널 모드로 시도해 보세요.`);

    if (prev) this.dispose(prev);
    const job: SetupJob = {
      agentId,
      kind,
      state: 'running',
      message: `${name} ${label}를 시작하는 중입니다…`,
      log: '',
      startedAt: Date.now(),
    };
    const entry: Entry = { job, ac: new AbortController(), lastEmit: 0 };
    this.entries.set(agentId, entry);

    // 작업 중에도 상태 감시는 계속 (사용자가 다른 경로로 끝내도 반영)
    this.agents.watch(agentId, kind);

    entry.timeout = setTimeout(() => {
      if (entry.job.state !== 'running') return;
      entry.ac.abort(new Error('timeout'));
      this.finish(entry, 'failed', `${label} 작업이 ${Math.round(JOB_TIMEOUT_MS / 60_000) || 1}분 안에 끝나지 않아 중단했습니다. 다시 시도해 주세요.`);
    }, JOB_TIMEOUT_MS);

    const onUpdate = (u: SetupUpdate) => {
      try {
        if (entry.job.state !== 'running' || this.entries.get(agentId) !== entry || !u) return;
        let changed = false;
        if (typeof u.message === 'string' && u.message.trim()) {
          const m = clean(u.message).trim();
          if (m !== entry.job.message) {
            entry.job.message = m;
            changed = true;
          }
        }
        if (u.url !== undefined) {
          const url = httpsUrl(u.url);
          if (url && url !== entry.job.url) {
            entry.job.url = url;
            changed = true;
          }
        }
        if (typeof u.log === 'string' && u.log) {
          // 정리는 누적 후 끝부분 전체에 다시 적용 (조각 경계에 걸친 토큰/ANSI 도 처리)
          const raw = (entry.job.log + stripAnsi(u.log)).slice(-LOG_MAX * 2);
          entry.job.log = redactSecrets(raw).slice(-LOG_MAX);
          changed = true;
        }
        if (changed) this.scheduleEmit(entry);
      } catch {
        /* 진행 보고 오류는 무시 */
      }
    };

    Promise.resolve()
      .then(() => fn.call(adapter, onUpdate, entry.ac.signal))
      .then(
        (out: SetupOutcome) => {
          const ok = !!out && out.ok === true;
          const msg = out && typeof out.message === 'string' && out.message.trim() ? clean(out.message).trim() : '';
          this.finish(entry, ok ? 'succeeded' : 'failed', msg || (ok ? `${label}를 마쳤습니다.` : `${label}에 실패했습니다.`));
        },
        (e: unknown) => {
          this.finish(entry, 'failed', `${label} 중 오류가 났습니다: ${clean(e instanceof Error ? e.message : String(e))}`);
        },
      );

    this.emitNow(entry);
    return { ...job };
  }

  cancel(agentId: string): SetupJob | null {
    const e = this.entries.get(agentId);
    if (!e) return null;
    if (e.job.state === 'running') {
      e.ac.abort(new Error('cancelled'));
      this.finish(e, 'cancelled', `${e.job.kind === 'login' ? '로그인' : '설치'} 작업을 중단했습니다.`);
    }
    return { ...e.job };
  }

  shutdown() {
    for (const e of this.entries.values()) {
      if (e.job.state === 'running') {
        e.ac.abort(new Error('shutdown'));
        this.finish(e, 'cancelled', '서버가 종료되어 작업을 중단했습니다.');
      }
      this.dispose(e);
    }
    this.entries.clear();
  }

  /* ---------------- 내부 ---------------- */

  private finish(entry: Entry, state: 'succeeded' | 'failed' | 'cancelled', message: string) {
    if (entry.job.state !== 'running') return;
    entry.job.state = state;
    entry.job.message = message;
    entry.job.finishedAt = Date.now();
    if (entry.timeout) clearTimeout(entry.timeout);
    entry.timeout = undefined;
    this.emitNow(entry); // 최종 상태는 항상 즉시
    const id = entry.job.agentId;
    // 바로 재검사해서 `agents` 갱신 (watcher 는 완료 조건이 맞으면 스스로 멈춘다)
    this.agents.recheck(id).catch(() => {});
    if (this.entries.get(id) === entry) {
      entry.expire = setTimeout(() => {
        if (this.entries.get(id) === entry) this.entries.delete(id);
      }, KEEP_FINISHED_MS);
      entry.expire.unref?.();
    }
  }

  private scheduleEmit(entry: Entry) {
    if (entry.emitTimer) return;
    const wait = entry.lastEmit + EMIT_INTERVAL_MS - Date.now();
    if (wait <= 0) return this.emitNow(entry);
    entry.emitTimer = setTimeout(() => {
      entry.emitTimer = undefined;
      if (this.entries.get(entry.job.agentId) === entry) this.emitNow(entry);
    }, wait);
  }

  private emitNow(entry: Entry) {
    if (entry.emitTimer) clearTimeout(entry.emitTimer);
    entry.emitTimer = undefined;
    entry.lastEmit = Date.now();
    this.emit({ type: 'agent.setup', job: { ...entry.job } });
  }

  private dispose(e: Entry) {
    if (e.timeout) clearTimeout(e.timeout);
    if (e.emitTimer) clearTimeout(e.emitTimer);
    if (e.expire) clearTimeout(e.expire);
  }
}
