import { create } from 'zustand';
import type { AgentInfo } from '../../../shared/protocol';
import type { SetupJob } from '../../../shared/protocol';
import { api, errorText, HttpError, type SetupMode } from './api';
import { useStore } from './store';

export type SetupKind = 'login' | 'install' | 'relogin';
export type SetupAction = 'login' | 'install' | null;

export interface SetupView {
  label: string;
  tone: 'ok' | 'bad' | 'warn';
  title?: string;
  /** 지금 필요한 조치 (버튼) */
  action: SetupAction;
  /** 사용하려면 조치가 필요한 상태인지 */
  blocked: boolean;
}

/** CLI 에이전트의 상세 연결 상태 → 표시용 */
export function setupView(a: AgentInfo): SetupView | null {
  const s = a.setup;
  if (!s) return null;
  if (!s.installed) {
    return {
      label: '설치 필요',
      tone: 'bad',
      title: a.unavailableReason || 'CLI가 설치되어 있지 않습니다',
      action: s.canInstall ? 'install' : null,
      blocked: true,
    };
  }
  if (s.auth === 'needed') {
    return {
      label: '로그인 필요',
      tone: 'bad',
      title: a.unavailableReason || '로그인이 필요합니다',
      action: s.canLogin ? 'login' : null,
      blocked: true,
    };
  }
  if (s.auth === 'unknown') {
    return {
      label: '사용 가능 (로그인 미확인)',
      tone: 'warn',
      title: s.authDetail || '로그인 상태를 미리 확인할 수 없습니다. 처음 호출할 때 확인됩니다.',
      action: null,
      blocked: false,
    };
  }
  return { label: '사용 가능', tone: 'ok', title: s.authDetail, action: null, blocked: false };
}

/**
 * 에이전트별 로그인/설치 진행 항목.
 * background: 서버의 SetupJob 이 상태를 이끈다 (POST 응답 + 'agent.setup' 이벤트).
 * terminal: 새 터미널 창 방식. 에이전트 상태(agents 이벤트)로 완료를 판별하고 10분 뒤 조용히 대기를 멈춘다.
 */
export interface SetupEntry {
  agentId: string;
  kind: SetupKind;
  mode: SetupMode;
  job?: SetupJob;
  /** terminal 모드 안내 문구 */
  message: string;
  started: boolean;
  startedAt: number;
  prevDetail?: string;
  /** terminal 모드 대기 상태 */
  waitStatus: 'waiting' | 'timeout';
  /** 사용자가 패널을 접어 둠 (작업은 계속) */
  hidden?: boolean;
  /** 409 등으로 다시 주목시킬 때 갱신 */
  flashAt?: number;
}

export function entryRunning(e: SetupEntry | undefined): boolean {
  if (!e) return false;
  return e.mode === 'background' ? e.job?.state === 'running' : e.waitStatus === 'waiting';
}

const TIMEOUT_MS = () => {
  // 테스트용 단축: localStorage['aiagent.setupTimeoutMs']
  try {
    const v = Number(localStorage.getItem('aiagent.setupTimeoutMs'));
    if (v > 0) return v;
  } catch {
    /* ignore */
  }
  return 10 * 60 * 1000;
};
const SUCCESS_DISMISS_MS = 4000;

interface SetupState {
  entries: Record<string, SetupEntry>;
  launching: Record<string, boolean>;
  rechecking: boolean;
  start: (agent: AgentInfo, kind: SetupKind, mode?: SetupMode) => Promise<void>;
  onJob: (job: SetupJob) => void;
  cancel: (agentId: string) => Promise<void>;
  dismiss: (agentId: string) => void;
  hide: (agentId: string) => void;
  focus: (agentId: string) => void;
  recheck: () => Promise<void>;
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
function clearTimer(id: string) {
  const t = timers.get(id);
  if (t) clearTimeout(t);
  timers.delete(id);
}

function agentOf(id: string): AgentInfo | undefined {
  return useStore.getState().agents.find((a) => a.id === id);
}

/** 설치는 끝났지만 아직 로그인이 필요한지 */
export function needsLoginAfter(e: SetupEntry): boolean {
  const a = agentOf(e.agentId);
  return e.kind === 'install' && !!a?.setup && a.setup.installed && a.setup.auth === 'needed' && a.setup.canLogin;
}

export const useSetup = create<SetupState>((set, get) => ({
  entries: {},
  launching: {},
  rechecking: false,

  start: async (agent, kind, mode = 'background') => {
    const existing = get().entries[agent.id];
    if (entryRunning(existing)) {
      get().focus(agent.id);
      return;
    }
    if (get().launching[agent.id]) return;
    set((s) => ({ launching: { ...s.launching, [agent.id]: true } }));
    try {
      const apiKind = kind === 'install' ? 'install' : 'login';
      const r = apiKind === 'install' ? await api.installAgent(agent.id, mode) : await api.loginAgent(agent.id, mode);
      clearTimer(agent.id);
      if (r.job && mode === 'background') {
        set((s) => ({
          entries: {
            ...s.entries,
            [agent.id]: {
              agentId: agent.id,
              kind,
              mode: 'background',
              job: r.job,
              message: r.message,
              started: r.started,
              startedAt: r.job!.startedAt,
              prevDetail: agent.setup?.authDetail,
              waitStatus: 'waiting',
            },
          },
        }));
        get().onJob(r.job);
      } else {
        const entry: SetupEntry = {
          agentId: agent.id,
          kind,
          mode: 'terminal',
          message: r.message,
          started: r.started,
          startedAt: Date.now(),
          prevDetail: agent.setup?.authDetail,
          waitStatus: r.started ? 'waiting' : 'timeout',
        };
        set((s) => ({ entries: { ...s.entries, [agent.id]: entry } }));
        if (r.started) {
          timers.set(
            agent.id,
            setTimeout(() => {
              const e = get().entries[agent.id];
              if (e && e.startedAt === entry.startedAt && e.mode === 'terminal') {
                set((s) => ({ entries: { ...s.entries, [agent.id]: { ...e, waitStatus: 'timeout' } } }));
              }
            }, TIMEOUT_MS()),
          );
        }
      }
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) {
        // 이미 진행 중인 작업이 있다: 그 패널을 보여 준다
        try {
          const job = await api.setupJob(agent.id);
          if (job) get().onJob(job);
        } catch {
          /* ignore */
        }
        get().focus(agent.id);
        if (!get().entries[agent.id]) useStore.getState().toast(`${agent.name}: ${errorText(e)}`, 'info');
      } else {
        const what = kind === 'install' ? '설치' : '로그인';
        useStore.getState().toast(`${agent.name} ${what} 시작 실패: ${errorText(e)}`);
      }
    } finally {
      set((s) => {
        const launching = { ...s.launching };
        delete launching[agent.id];
        return { launching };
      });
    }
  },

  onJob: (job) => {
    const id = job.agentId;
    const prev = get().entries[id];
    if (job.state === 'cancelled') {
      get().dismiss(id);
      return;
    }
    // 이미 지난 작업 이벤트로 새 작업 패널을 덮어쓰지 않는다
    if (prev?.job && prev.job.startedAt > job.startedAt) return;
    const kind: SetupKind = prev && prev.mode === 'background' && prev.kind === 'relogin' && job.kind === 'login' ? 'relogin' : job.kind;
    const entry: SetupEntry = {
      agentId: id,
      kind,
      mode: 'background',
      job,
      message: job.message,
      started: true,
      startedAt: job.startedAt,
      prevDetail: prev?.prevDetail,
      waitStatus: 'waiting',
      hidden: prev?.hidden && job.state === 'running',
      flashAt: prev?.flashAt,
    };
    set((s) => ({ entries: { ...s.entries, [id]: entry } }));
    if (job.state === 'succeeded' && prev?.job?.state !== 'succeeded') {
      const a = agentOf(id);
      if (a) {
        const what = job.kind === 'install' ? '설치' : '로그인';
        useStore.getState().toast(`${a.name} ${what} 완료`, 'success');
      }
      // 최신 상태를 바로 반영 (서버도 agents 이벤트를 보내지만 확실히)
      void get().recheck().then(() => {
        const e = get().entries[id];
        if (e && needsLoginAfter(e)) return; // 설치 후 로그인 버튼을 패널에 남겨 둔다
        clearTimer(id);
        timers.set(
          id,
          setTimeout(() => {
            const cur = get().entries[id];
            if (cur?.job?.state === 'succeeded' && cur.job.startedAt === job.startedAt) get().dismiss(id);
          }, SUCCESS_DISMISS_MS),
        );
      });
    }
  },

  cancel: async (agentId) => {
    try {
      const job = await api.cancelSetupJob(agentId);
      if (job) get().onJob(job);
      else get().dismiss(agentId);
    } catch (e) {
      useStore.getState().toast(`취소 실패: ${errorText(e)}`);
    }
  },

  dismiss: (agentId) => {
    clearTimer(agentId);
    set((s) => {
      const entries = { ...s.entries };
      delete entries[agentId];
      return { entries };
    });
  },

  hide: (agentId) =>
    set((s) => (s.entries[agentId] ? { entries: { ...s.entries, [agentId]: { ...s.entries[agentId], hidden: true } } } : s)),

  focus: (agentId) =>
    set((s) =>
      s.entries[agentId]
        ? { entries: { ...s.entries, [agentId]: { ...s.entries[agentId], hidden: false, flashAt: Date.now() } } }
        : s,
    ),

  recheck: async () => {
    set({ rechecking: true });
    try {
      useStore.getState().setAgents(await api.refreshAgents());
    } catch (e) {
      useStore.getState().toast(`다시 확인 실패: ${errorText(e)}`);
    } finally {
      set({ rechecking: false });
    }
  },
}));

/** 페이지 로드/재연결 후: 준비 안 된 CLI 에이전트의 진행 중(또는 방금 실패한) 작업을 복원 */
export async function restoreSetupJobs(): Promise<void> {
  const agents = useStore.getState().agents.filter((a) => a.setup && setupView(a)?.blocked);
  await Promise.all(
    agents.map(async (a) => {
      try {
        const job = await api.setupJob(a.id);
        if (!job) return;
        const recentFail = job.state === 'failed' && Date.now() - (job.finishedAt ?? job.startedAt) < 10 * 60 * 1000;
        if (job.state === 'running' || recentFail) useSetup.getState().onJob(job);
      } catch {
        /* 서버가 아직 지원하지 않으면 무시 */
      }
    }),
  );
}

function terminalDone(e: SetupEntry, a: AgentInfo): boolean {
  const s = a.setup;
  if (e.kind === 'install') return !!s?.installed;
  if (e.kind === 'login') return a.available && s?.auth !== 'needed';
  // relogin: 계정 설명이 바뀌었을 때만 완료로 본다
  return s?.auth === 'ok' && s.authDetail !== e.prevDetail;
}

/** terminal 모드: agents 목록이 바뀔 때마다 완료 여부 확인 */
useStore.subscribe((s, prev) => {
  if (s.agents === prev.agents) return;
  const { entries, dismiss } = useSetup.getState();
  for (const e of Object.values(entries)) {
    if (e.mode !== 'terminal') continue;
    const a = s.agents.find((x) => x.id === e.agentId);
    if (!a || !terminalDone(e, a)) continue;
    dismiss(e.agentId);
    const toast = useStore.getState().toast;
    if (e.kind === 'install') {
      toast(
        a.setup?.auth === 'needed' ? `${a.name} 설치 완료 — 이제 로그인하세요` : `${a.name} 설치 완료 — 이제 사용할 수 있습니다`,
        'success',
      );
    } else {
      toast(`${a.name} 로그인 완료${a.setup?.authDetail ? ` (${a.setup.authDetail})` : ''} — 이제 사용할 수 있습니다`, 'success');
    }
  }
});
