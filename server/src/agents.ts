/**
 * 에이전트 레지스트리: 어댑터 정적 정보 + 가용성 캐시 + 사용자 오버라이드 → AgentInfo.
 */
import type { AgentInfo, AgentSetup, UpdateAgentBody } from '../../shared/protocol';
import type { AgentAdapter, Availability } from './adapters/types';
import type { AgentOverride, Store } from './store';

const AVAILABILITY_TIMEOUT_MS = 15_000;
/** 로그인/설치 시작 후 재검사 주기와 최대 기간 (env 는 테스트용) */
const WATCH_INTERVAL_MS = Number(process.env.AGENT_WATCH_INTERVAL_MS) || 5_000;
const WATCH_MAX_MS = Number(process.env.AGENT_WATCH_MAX_MS) || 10 * 60_000;

type WatchKind = 'login' | 'install';

/** 시간 제한 + 예외 흡수. 실패/시간 초과면 fallback(사유) */
async function capped<T>(fn: () => Promise<T>, fallback: (reason: string) => T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback('확인 시간 초과')), AVAILABILITY_TIMEOUT_MS);
    });
    return await Promise.race([Promise.resolve().then(fn), timeout]);
  } catch (e) {
    return fallback(`확인 실패: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function validSetup(x: unknown): AgentSetup | undefined {
  if (!x || typeof x !== 'object') return undefined;
  const o = x as Record<string, unknown>;
  if (typeof o.installed !== 'boolean') return undefined;
  const setup: AgentSetup = {
    installed: o.installed,
    auth: o.auth === 'ok' || o.auth === 'needed' ? o.auth : 'unknown',
    canLogin: o.canLogin === true,
    canInstall: o.canInstall === true,
  };
  if (typeof o.authDetail === 'string' && o.authDetail) setup.authDetail = o.authDetail;
  if (typeof o.loginCommand === 'string' && o.loginCommand) setup.loginCommand = o.loginCommand;
  if (typeof o.installCommand === 'string' && o.installCommand) setup.installCommand = o.installCommand;
  return setup;
}

export class AgentRegistry {
  private adapters = new Map<string, AgentAdapter>();
  private availability = new Map<string, Availability>();
  private setups = new Map<string, AgentSetup>();
  private watchers = new Map<string, { timer: NodeJS.Timeout; kind: WatchKind; until: number }>();
  private inflight = new Map<string, Promise<Availability>>();
  private overrides: Map<string, AgentOverride>;

  constructor(
    adapters: AgentAdapter[],
    private store: Store,
    private onChange: (agents: AgentInfo[]) => void,
  ) {
    for (const a of adapters) {
      if (this.adapters.has(a.id)) {
        console.warn(`[agents] 중복 어댑터 id 무시: ${a.id}`);
        continue;
      }
      this.adapters.set(a.id, a);
    }
    this.overrides = store.getAgentOverrides();
  }

  has(id: string) {
    return this.adapters.has(id);
  }

  adapter(id: string): AgentAdapter | undefined {
    return this.adapters.get(id);
  }

  /** 게스트(직접 호출 불가, GitHub 댓글로 참여) 에이전트인지 */
  isGuest(id: string): boolean {
    return this.adapters.get(id)?.kind === 'guest';
  }

  /** 어댑터가 선언한 추가 별칭 (id/name 제외). AgentInfo 에는 노출하지 않는다. */
  aliases(id: string): string[] {
    const a = this.adapters.get(id)?.aliases;
    return Array.isArray(a) ? a.filter((x) => typeof x === 'string' && x.trim()) : [];
  }

  info(id: string): AgentInfo | undefined {
    const a = this.adapters.get(id);
    if (!a) return undefined;
    const o = this.overrides.get(id) ?? {};
    const av = this.availability.get(id);
    const info: AgentInfo = {
      id: a.id,
      name: o.name ?? a.name,
      provider: a.provider,
      kind: a.kind,
      color: o.color ?? a.color,
      available: av?.available ?? false,
      enabled: o.enabled ?? true,
    };
    // 모델 목록이 있는 에이전트는 목록 안의 값만 인정한다. 예전에 글자로 적어 둔 값("opus 5.5" 등)은
    // CLI 가 받지 못하는 이름일 수 있으므로 무시하고 기본 모델을 쓴다(DB 의 값은 다음 저장 때 덮어쓴다).
    const saved = o.model && (!a.modelOptions?.length || a.modelOptions.includes(o.model)) ? o.model : undefined;
    const model = saved ?? a.defaultModel;
    if (model) info.model = model;
    if (a.defaultModel) info.defaultModel = a.defaultModel;
    if (a.modelOptions?.length) info.modelOptions = [...a.modelOptions];
    if (a.effortOptions?.length) {
      info.effortOptions = [...a.effortOptions];
      if (a.defaultEffort) info.defaultEffort = a.defaultEffort;
      // 저장된 값이 더 이상 지원되지 않으면 기본값으로
      const effort = o.effort && a.effortOptions.includes(o.effort) ? o.effort : a.defaultEffort;
      if (effort) info.effort = effort;
    }
    if (!av) info.unavailableReason = '가용성 확인 중';
    else if (!av.available) info.unavailableReason = av.reason ?? '사용할 수 없음';
    const setup = this.setups.get(id);
    if (setup) info.setup = { ...setup };
    if (o.systemPrompt) info.systemPrompt = o.systemPrompt;
    return info;
  }

  list(): AgentInfo[] {
    return [...this.adapters.keys()].map((id) => this.info(id)!);
  }

  /** 가용성 결과가 아직 없으면 (진행 중인 검사를) 기다린다. */
  async ensureChecked(id: string): Promise<void> {
    if (this.availability.has(id)) return;
    await (this.inflight.get(id) ?? this.check(id));
  }

  private check(id: string): Promise<Availability> {
    const existing = this.inflight.get(id);
    if (existing) return existing;
    const a = this.adapters.get(id);
    if (!a) return Promise.resolve({ available: false, reason: '등록되지 않은 에이전트' });
    const p = (async () => {
      const [av, setup] = await Promise.all([
        capped<Availability>(
          () => a.checkAvailability(),
          (reason) => ({ available: false, reason: `가용성 ${reason}` }),
        ).then((r) => (r && typeof r.available === 'boolean' ? r : { available: false, reason: '잘못된 가용성 응답' })),
        a.checkSetup
          ? capped<AgentSetup | undefined>(() => a.checkSetup!(), () => undefined).then(validSetup)
          : Promise.resolve(undefined),
      ]);
      return { av, setup };
    })().then(({ av, setup }) => {
      const before = this.availability.has(id) ? JSON.stringify(this.info(id)) : undefined;
      this.availability.set(id, av);
      if (setup) this.setups.set(id, setup);
      else this.setups.delete(id);
      this.inflight.delete(id);
      if (before !== JSON.stringify(this.info(id))) this.onChange(this.list());
      return av;
    });
    this.inflight.set(id, p);
    return p;
  }

  /** 한 에이전트만 재검사 */
  async recheck(id: string): Promise<AgentInfo | undefined> {
    await this.check(id);
    return this.info(id);
  }

  /**
   * 로그인/설치 창을 띄운 뒤: WATCH_INTERVAL 마다 재검사 (최대 WATCH_MAX).
   * 바뀌면 check() 가 onChange 로 `agents` 를 보낸다. 완료(로그인: available / 설치: installed)되면 멈춘다.
   * 에이전트당 하나 — 새로 시작하면 이전 감시는 교체된다.
   */
  watch(id: string, kind: WatchKind) {
    this.unwatch(id);
    const until = Date.now() + WATCH_MAX_MS;
    const timer = setInterval(() => {
      const w = this.watchers.get(id);
      if (!w || w.timer !== timer) return;
      if (Date.now() > w.until) return this.unwatch(id);
      if (this.inflight.has(id)) return;
      this.check(id)
        .then(() => {
          const cur = this.watchers.get(id);
          if (!cur || cur.timer !== timer) return;
          const info = this.info(id);
          const done = kind === 'login' ? !!info?.available : !!info?.setup?.installed;
          if (done || Date.now() > cur.until) this.unwatch(id);
        })
        .catch(() => {});
    }, WATCH_INTERVAL_MS);
    timer.unref?.();
    this.watchers.set(id, { timer, kind, until });
  }

  unwatch(id: string) {
    const w = this.watchers.get(id);
    if (w) clearInterval(w.timer);
    this.watchers.delete(id);
  }

  /** 테스트/상태 확인용 */
  watching(id: string): WatchKind | undefined {
    return this.watchers.get(id)?.kind;
  }

  shutdown() {
    for (const id of [...this.watchers.keys()]) this.unwatch(id);
  }

  /** 모든 에이전트 가용성 검사 (병렬). 결과는 캐시되고 바뀔 때마다 onChange. */
  async refreshAll(): Promise<AgentInfo[]> {
    await Promise.all([...this.adapters.keys()].map((id) => this.check(id)));
    return this.list();
  }

  update(id: string, body: UpdateAgentBody): AgentInfo {
    const o: AgentOverride = { ...(this.overrides.get(id) ?? {}) };
    if (body.name !== undefined) o.name = body.name.trim();
    if (body.enabled !== undefined) o.enabled = body.enabled;
    if (body.model !== undefined) {
      if (body.model.trim()) o.model = body.model.trim();
      else delete o.model;
    }
    if (body.effort !== undefined) {
      if (body.effort.trim()) o.effort = body.effort.trim();
      else delete o.effort;
    }
    if (body.systemPrompt !== undefined) {
      if (body.systemPrompt.trim()) o.systemPrompt = body.systemPrompt;
      else delete o.systemPrompt;
    }
    if (body.color !== undefined) o.color = body.color;
    this.overrides.set(id, o);
    this.store.saveAgentOverride(id, o);
    this.onChange(this.list());
    return this.info(id)!;
  }
}
