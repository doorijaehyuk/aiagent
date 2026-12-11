/**
 * Codex CLI 어댑터 (kind 'cli', provider 'openai').
 *
 * 호출: codex exec --json --sandbox workspace-write --skip-git-repo-check --ephemeral --color never
 *              -c approval_policy="never" -C <workdir> [-m <model>] -
 *   - exec = 비대화형 1회 실행, 프롬프트는 '-' 로 stdin에서 읽음
 *   - workspace-write 샌드박스 + approval never = 작업 폴더 안에서 쓰기/명령 실행, 그 밖은 거부되고 승인 대기로 멈추지 않음
 *   - --json 은 JSONL 이벤트를 내보내지만 텍스트 델타는 없고 완성된 item만 온다.
 *     중간 해설(도구 호출 전 메시지)을 배제하려고 마지막 agent_message만 턴 종료 시 내보낸다.
 *   - 기본 모델은 gpt-6.2-sol, 추론 강도는 medium (에이전트 설정의 모델 / CODEX_REASONING_EFFORT 로 변경).
 *     모델이 거부되면(model_not_found) CODEX_FALLBACK_MODEL(기본 gpt-5.6-terra)로 한 번 자동 재시도한다.
 *   - ENABLE_PAID_API_AGENTS=1 이 아니면 OPENAI_API_KEY/CODEX_API_KEY 를 자식 env에서 제거.
 */
import type { AgentAdapter, AgentChunk, AgentRequest, Availability, SetupOutcome } from './types';
import { commonFailure, exclusive, installFailureMessage, runHidden } from './setup-hidden';
import type { AgentSetup, SetupLaunchResult } from '../../../shared/protocol';
import { availabilityFromSetup, commandFor, guardedLaunch, headlessLoginMessage, isHeadlessServer, npmGlobalInstall } from './setup';
import { buildCliPrompt, createReplyFilter } from './prompt';
import { classifyError, cliEnv, friendlyError, modelOptions, quickRun, resolveCommand, runCli, timeoutMs, type ResolvedCommand } from './cli-process';

const HINTS = {
  auth: isHeadlessServer()
    ? 'Codex 로그인이 필요합니다. 서버에 SSH 로 접속해 `codex login --device-auth` 를 실행한 뒤 다시 시도하세요.'
    : 'Codex 로그인이 필요합니다. 에이전트 목록의 로그인 버튼을 누르거나 터미널에서 `codex login`을 실행한 뒤 다시 시도하세요.',
  quota: 'Codex 사용량 한도에 도달했습니다. 잠시 후 다시 시도하거나 ChatGPT 요금제를 확인하세요.',
  model:
    'Codex에서 이 모델을 사용할 수 없습니다. 에이전트 설정에서 사용 가능한 모델(예: gpt-5.6-terra)을 지정하거나 ~/.codex/config.toml 의 model 값을 확인하세요.',
};

function resolve() {
  return resolveCommand('codex', { envVar: 'CODEX_CLI_PATH' });
}

const INSTALL_CMD = 'npm i -g @openai/codex';
/**
 * 헤드리스 서버(SSH)에서는 기기 코드 로그인: localhost:1455 콜백 없이, 출력된 주소를 내 PC 브라우저에서 열고 코드를 입력한다.
 * (`--device-auth` 플래그는 codex-cli 0.144 의 `codex login --help` 로 확인.)
 */
const SSH_LOGIN_CMD = 'codex login --device-auth';
const loginCmd = () => (isHeadlessServer() ? SSH_LOGIN_CMD : 'codex login');
const headlessLogin = () =>
  headlessLoginMessage('Codex', SSH_LOGIN_CMD, '출력되는 주소를 내 PC 브라우저에서 열고 ChatGPT 계정으로 로그인한 뒤 화면의 코드를 입력하세요.');

/**
 * 로그인 상태: `codex login status` (모델 호출 없음, ~0.3초, ~/.codex/auth.json 기반).
 * 출력 요약만 해석하고 원문(API 키 일부가 마스킹돼 찍힐 수 있음)은 돌려주지 않는다.
 * 한계: 토큰이 만료/폐기돼도 auth.json 이 남아 있으면 "Logged in" 으로 보인다 → send()에서 인증 오류로 드러남.
 */
async function codexSetup(): Promise<AgentSetup> {
  const cmd = resolve();
  const base = { canLogin: !isHeadlessServer(), canInstall: true, loginCommand: loginCmd(), installCommand: INSTALL_CMD };
  if (!cmd) return { installed: false, auth: 'unknown', ...base };
  const s = await quickRun(cmd, ['login', 'status'], 5000, cliEnv(['OPENAI_API_KEY', 'CODEX_API_KEY']));
  if (s.timedOut || s.code === null) return { installed: true, auth: 'unknown', authDetail: '상태 확인 실패', ...base };
  if (/not logged in/i.test(s.out)) return { installed: true, auth: 'needed', ...base };
  if (s.ok && /logged in/i.test(s.out)) {
    const detail = /chatgpt/i.test(s.out)
      ? 'ChatGPT 계정 로그인'
      : /api key/i.test(s.out)
        ? 'API 키 로그인 (종량제 과금)'
        : /access token/i.test(s.out)
          ? '액세스 토큰 로그인'
          : '로그인됨';
    return { installed: true, auth: 'ok', authDetail: detail, ...base };
  }
  return { installed: true, auth: 'unknown', ...base };
}

/** turn.failed 의 message 안에 JSON이 중첩되어 오는 경우가 많다 → 안쪽 message 추출 */
function unwrapMessage(msg: unknown): string {
  if (typeof msg !== 'string') return JSON.stringify(msg ?? '');
  try {
    const j = JSON.parse(msg);
    const inner = j?.error?.message ?? j?.message;
    const code = j?.error?.code;
    if (typeof inner === 'string') return code ? `${inner} (${code})` : inner;
  } catch {
    /* 그대로 */
  }
  return msg;
}

const EFFORTS = ['minimal', 'low', 'medium', 'high'];
/** 기본 추론 강도: medium. CODEX_REASONING_EFFORT 로 바꾸고, off 면 넘기지 않는다(~/.codex/config.toml 값 사용). 대시보드에서 고른 값이 우선한다. */
function defaultEffort(): string | undefined {
  const v = (process.env.CODEX_REASONING_EFFORT?.trim() || 'medium').toLowerCase();
  return EFFORTS.includes(v) ? v : undefined;
}

export const codexAdapter: AgentAdapter = {
  id: 'codex',
  name: 'Codex',
  provider: 'openai',
  kind: 'cli',
  defaultModel: 'gpt-6.2-sol',
  modelOptions: modelOptions(['gpt-6.2-sol', 'gpt-5.6-terra'], 'CODEX_MODELS'),
  effortOptions: EFFORTS,
  defaultEffort: defaultEffort(),
  color: '#10a37f',

  async checkAvailability(): Promise<Availability> {
    return availabilityFromSetup(await codexSetup(), 'Codex');
  },

  checkSetup: () => codexSetup(),

  async startLogin(): Promise<SetupLaunchResult> {
    if (isHeadlessServer()) return { started: false, message: headlessLogin() };
    const cmd = resolve();
    const c = cmd && commandFor(cmd, ['login']);
    if (!c) return { started: false, message: `Codex CLI를 찾을 수 없습니다. 먼저 설치하세요: ${INSTALL_CMD}` };
    return guardedLaunch(
      'codex-login',
      { title: 'Codex 로그인', ...c, env: cliEnv(['OPENAI_API_KEY', 'CODEX_API_KEY']), note: '브라우저가 열리면 ChatGPT 계정으로 로그인하세요.' },
      '새 창에서 Codex 로그인을 시작했습니다. 열린 브라우저에서 ChatGPT 계정으로 로그인한 뒤, 창에 "완료"가 보이면 닫고 상태를 새로고침하세요.',
      'Codex 로그인 창이 이미 열려 있습니다. 그 창에서 진행하세요 (30초 뒤 다시 열 수 있습니다).',
    );
  },

  /**
   * 창 없는 로그인: `codex login` 은 localhost:1455 콜백 서버를 띄우고 기본 브라우저로 auth.openai.com 을 연다.
   * 주소는 stderr 에 찍힌다 → onUpdate({url}). 브라우저에서 로그인을 마치면 0 으로 종료.
   */
  runLogin(onUpdate, signal): Promise<SetupOutcome> {
    return exclusive('codex', 'Codex 로그인/설치가 이미 진행 중입니다.', async () => {
      if (isHeadlessServer()) return { ok: false, message: headlessLogin() };
      const cmd = resolve();
      const c = cmd && commandFor(cmd, ['login']);
      if (!c) return { ok: false, message: `Codex CLI가 설치되어 있지 않습니다. 먼저 설치하세요 (${INSTALL_CMD}).` };
      onUpdate({ message: '브라우저에 ChatGPT 로그인 페이지를 여는 중…' });
      const r = await runHidden(
        { ...c, env: cliEnv(['OPENAI_API_KEY', 'CODEX_API_KEY']), urlHosts: ['auth.openai.com', 'chatgpt.com', 'openai.com'] },
        (u) => onUpdate(u.url ? { ...u, message: '열린 브라우저에서 ChatGPT 계정으로 로그인하세요. 탭이 안 열렸으면 아래 링크를 여세요.' } : u),
        signal,
      );
      const common = commonFailure(r, 'Codex 로그인');
      if (common) return common;
      if (r.code === 0) {
        const s = await codexSetup();
        return s.auth === 'ok'
          ? { ok: true, message: `Codex 로그인 완료 (${s.authDetail ?? '로그인됨'}).` }
          : { ok: false, message: 'Codex 로그인 과정은 끝났지만 로그인 상태가 확인되지 않습니다. 다시 시도하세요.' };
      }
      if (/address already in use|os error 10048|1455/i.test(r.log) && /in use|10048|bind/i.test(r.log)) {
        return { ok: false, message: 'Codex 로그인용 포트(1455)가 이미 사용 중입니다. 열려 있는 다른 `codex login` 을 닫고 다시 시도하세요.' };
      }
      return { ok: false, message: `Codex 로그인 실패 (종료 코드 ${r.code}). 로그를 확인하거나 터미널 모드로 시도하세요.` };
    });
  },

  runInstall(onUpdate, signal): Promise<SetupOutcome> {
    return exclusive('codex', 'Codex 로그인/설치가 이미 진행 중입니다.', async () => {
      const c = npmGlobalInstall('@openai/codex');
      if (!c) return { ok: false, message: `npm 을 찾을 수 없습니다. 터미널에서 직접 실행하세요: ${INSTALL_CMD}` };
      onUpdate({ message: 'Codex CLI 설치 중 (npm i -g @openai/codex)…' });
      const r = await runHidden({ ...c, env: cliEnv(['OPENAI_API_KEY', 'CODEX_API_KEY']) }, onUpdate, signal);
      const common = commonFailure(r, 'Codex 설치');
      if (common) return common;
      if (r.code === 0 && resolve()) return { ok: true, message: 'Codex CLI 설치 완료. 이제 로그인하세요.' };
      return { ok: false, message: installFailureMessage(r.log, 'Codex 설치') };
    });
  },

  async startInstall(): Promise<SetupLaunchResult> {
    const c = npmGlobalInstall('@openai/codex');
    if (!c) return { started: false, message: `npm을 찾을 수 없습니다. 터미널에서 직접 실행하세요: ${INSTALL_CMD}` };
    return guardedLaunch(
      'codex-install',
      { title: 'Codex 설치', ...c },
      '새 창에서 Codex CLI 설치(npm i -g @openai/codex)를 시작했습니다. "완료"가 보이면 창을 닫고 로그인 버튼을 누르세요.',
      'Codex 설치 창이 이미 열려 있습니다.',
    );
  },

  async *send(req: AgentRequest): AsyncIterable<AgentChunk> {
    const cmd = resolve();
    if (!cmd) throw new Error('Codex CLI(codex)를 찾을 수 없습니다. `npm i -g @openai/codex`로 설치하세요.');

    let r = await runOnce(cmd, req, req.model);
    // 사용자 config(또는 지정) 모델이 거부되면 대체 모델로 한 번 자동 재시도. ~/.codex 는 건드리지 않는다.
    if (r.kind === 'error' && r.modelRejected) {
      const fallback = process.env.CODEX_FALLBACK_MODEL?.trim() || DEFAULT_FALLBACK_MODEL;
      if (fallback && fallback !== req.model) {
        const first = r.error.message;
        r = await runOnce(cmd, req, fallback);
        if (r.kind === 'error') {
          const firstRaw = first.split('[원문] ')[1]?.split('\n')[0] ?? '';
          r.error.message = `${r.error.message}\n\n(대체 모델 ${fallback}로 재시도했지만 실패했습니다. 처음 오류: ${firstRaw.slice(0, 300)})`;
        }
      }
    }
    if (r.kind === 'aborted') return;
    if (r.kind === 'error') throw r.error;
    const filter = createReplyFilter(req);
    const text = filter.push(r.text) + filter.flush();
    if (text) yield { type: 'text', delta: text };
  },
};

const DEFAULT_FALLBACK_MODEL = 'gpt-5.6-terra';

type RunOutcome =
  | { kind: 'ok'; text: string }
  | { kind: 'aborted' }
  | { kind: 'error'; error: Error; modelRejected: boolean };

async function runOnce(cmd: ResolvedCommand, req: AgentRequest, model: string | undefined): Promise<RunOutcome> {
    const args = [
      'exec',
      '--json',
      // 개발 모드: 작업 폴더 안에서 쓰기·명령 실행, 네트워크(npm, git) 허용. 폴더 밖 쓰기는 샌드박스가 막는다.
      // 대화 모드: 읽기 전용.
      ...(req.dev ? ['--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=true'] : ['--sandbox', 'read-only']),
      '--skip-git-repo-check',
      '--ephemeral',
      '--color', 'never',
      '-c', 'approval_policy="never"',
      '-C', req.workdir,
    ];
    if (model) args.push('-m', model);
    const effort = req.effort;
    if (effort && EFFORTS.includes(effort)) args.push('-c', `model_reasoning_effort="${effort}"`);
    args.push('-');

    const limit = timeoutMs();
    const run = runCli({
      cmd,
      args,
      cwd: req.workdir,
      input: buildCliPrompt(req, { includeSystem: true }),
      signal: req.signal,
      timeoutMs: limit,
      // 유료 플래그가 꺼져 있으면 API 키 변수를 빼서 ChatGPT 로그인(구독)만 쓰게 한다
      env: cliEnv(['OPENAI_API_KEY', 'CODEX_API_KEY']),
    });

    let lastMessage = '';
    let failure = '';
    let completed = false;
    try {
      for await (const line of run.lines) {
        if (!line.startsWith('{')) continue;
        let ev: any;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') {
          lastMessage = ev.item.text;
        } else if (ev.type === 'turn.failed') {
          failure = unwrapMessage(ev.error?.message);
        } else if (ev.type === 'error' && !failure) {
          failure = unwrapMessage(ev.message);
        } else if (ev.type === 'turn.completed') {
          completed = true;
        }
      }
    } finally {
      run.kill(); // 소비자가 중간에 멈춘 경우 대비 (이미 종료됐으면 무시됨)
    }
    const res = await run.done;
    if (req.signal.aborted || res.aborted) return { kind: 'aborted' };
    if (res.spawnError) return { kind: 'error', error: friendlyError('Codex', res.spawnError.message, HINTS), modelRejected: false };
    if (res.timedOut) {
      return { kind: 'error', error: friendlyError('Codex', res.stderrTail, HINTS, { timedOut: true, timeoutMs: limit }), modelRejected: false };
    }
    if (!completed || failure) {
      const detail = [failure, res.stderrTail].filter(Boolean).join('\n') || `종료 코드 ${res.code}`;
      return { kind: 'error', error: friendlyError('Codex', detail, HINTS), modelRejected: classifyError(failure || detail) === 'model' };
    }
    return { kind: 'ok', text: lastMessage };
}
