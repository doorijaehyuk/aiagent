/**
 * Gemini CLI 어댑터 (kind 'cli', provider 'google').
 *
 * 호출: gemini -p "<고정 안내문>" --output-format stream-json [-m <model>]   (프롬프트 본문은 stdin)
 *   - -p 가 있으면 헤드리스(비대화형) 모드이며 -p 값은 stdin 내용 뒤에 덧붙는다.
 *   - 헤드리스 + 기본 승인 모드에서는 승인이 필요한 도구(셸/쓰기/편집)가 아예 제외된다 → 멈추지 않음.
 *     (--approval-mode plan 은 experimental.plan 설정이 있어야 해서 쓰지 않는다. yolo/auto_edit 금지.)
 *   - stream-json: {"type":"message","role":"assistant","content":"…","delta":true} 를 실시간 스트리밍.
 */
import type { AgentAdapter, AgentChunk, AgentRequest, Availability, SetupOutcome } from './types';
import { commonFailure, exclusive, installFailureMessage, runHidden } from './setup-hidden';
import { mkdirSync, statSync } from 'node:fs';

function fileMtime(p: string): number | null {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return null;
  }
}
import { buildCliPrompt, createReplyFilter } from './prompt';
import { cliEnv, friendlyError, home, packageVersion, paidApiEnabled, resolveCommand, runCli, timeoutMs } from './cli-process';
import type { AgentSetup, SetupLaunchResult } from '../../../shared/protocol';
import { availabilityFromSetup, commandFor, guardedLaunch, headlessLoginMessage, isHeadlessServer, npmGlobalInstall } from './setup';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HINTS = {
  auth: isHeadlessServer()
    ? 'Gemini CLI 로그인이 필요합니다. 서버에 SSH 로 접속해 `gemini`를 실행하고 "Login with Google"로 로그인(주소를 내 PC 브라우저에서 열고 코드 붙여 넣기)한 뒤 다시 시도하세요.'
    : 'Gemini CLI 로그인이 필요합니다. 에이전트 목록의 로그인 버튼을 누르거나 터미널에서 `gemini`를 실행해 "Login with Google"로 로그인한 뒤 다시 시도하세요.',
  quota: 'Gemini 사용량 한도에 도달했습니다. 잠시 후 다시 시도하세요.',
  model: 'Gemini CLI에서 이 모델을 사용할 수 없습니다. 에이전트 설정의 모델을 바꾸거나 비워 두세요.',
};

/** gemini-cli 종료 코드 → 설명 */
const EXIT_CODES: Record<number, string> = {
  41: 'authentication required',
  42: 'invalid input',
  44: 'sandbox error',
  52: 'config error',
  53: 'turn limit exceeded',
};

function resolve() {
  const appdata = process.env.APPDATA;
  // POSIX 의 ~/.npm-global/bin, nvm, /usr/local/bin 등은 resolveCommand 가 기본 후보(posixBinDirs)로 찾는다.
  return resolveCommand('gemini', {
    envVar: 'GEMINI_CLI_PATH',
    extraCandidates: process.platform === 'win32' && appdata ? [path.join(appdata, 'npm', 'gemini.cmd')] : [path.join(home, '.npm-global', 'bin', 'gemini')],
  });
}

/** 사용자 설정(~/.gemini/settings.json)에 지정된 인증 방식. 읽기만 하고 절대 쓰지 않는다. */
function geminiAuthConfig(): { dir: string; configured?: string } {
  const dir = path.join(process.env.GEMINI_CLI_HOME || os.homedir(), '.gemini');
  let configured: string | undefined;
  try {
    const raw = readFileSync(path.join(dir, 'settings.json'), 'utf8');
    const json = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, ''));
    const v = json?.security?.auth?.selectedType ?? json?.selectedAuthType;
    if (typeof v === 'string' && v) configured = v;
  } catch {
    /* 파일 없음/파싱 실패 → 미지정 */
  }
  return { dir, configured };
}

/**
 * Gemini CLI 자식 env.
 * - 유료 플래그가 꺼져 있으면 API 키/Vertex 변수 제거.
 * - settings.json 에 인증 방식이 없으면 GOOGLE_GENAI_USE_GCA=true 로 "Login with Google" 을 지정한다
 *   (CLI 의 getAuthTypeFromEnv 가 인식. 사용자 settings.json 을 수정할 필요가 없다).
 */
function geminiEnv(extra?: { forLogin?: boolean }): NodeJS.ProcessEnv {
  const env = cliEnv(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI']);
  const { configured } = geminiAuthConfig();
  const usingPaidKey = paidApiEnabled() && !!env.GEMINI_API_KEY;
  if (extra?.forLogin || (!configured && !usingPaidKey)) env.GOOGLE_GENAI_USE_GCA = 'true';
  if (extra?.forLogin) {
    // 브라우저 실행을 막는 변수 제거 (CLI 의 shouldAttemptBrowserLaunch / NO_BROWSER)
    for (const k of ['NO_BROWSER', 'CI', 'DEBIAN_FRONTEND', 'GITHUB_ACTIONS', 'BROWSER']) delete env[k];
  }
  return env;
}

const RETIRED_RE = /no longer supported for Gemini Code Assist for individuals|migrate to the Antigravity/i;
const RETIRED_MSG =
  'Gemini CLI 는 개인 Google 계정 지원이 종료되었습니다 (Google 로그인은 되지만 "Gemini Code Assist for individuals" 사용이 거부됨). ' +
  '같은 Google 계정으로 Antigravity 에이전트를 사용하세요 (에이전트 목록에서 Antigravity 설치·로그인 후 켜기). Gemini 에이전트는 꺼 두는 것을 권장합니다. ' +
  '(Google Cloud 프로젝트가 있으면 서버 환경변수 GOOGLE_CLOUD_PROJECT 를 설정해 계속 쓸 수도 있지만 요금이 부과될 수 있습니다.)';
const RETIRED_DETAIL = '개인 계정 지원 종료 — Antigravity 를 사용하세요';

/**
 * 개인 계정 거부를 실제로 본 시점의 oauth_creds.json 수정 시각. 로그인 파일만으로는 "사용 가능"으로 보이므로,
 * 거부를 한 번 확인하면 같은 자격 증명이 유지되는 동안 가용성에서 "사용 불가"로 표시한다.
 * 메모리에만 두므로 서버를 재시작하거나 다시 로그인하면(파일 시각 변경) 풀린다.
 */
let retiredCredsMtime: number | null = null;
function markRetired() {
  retiredCredsMtime = fileMtime(path.join(geminiAuthConfig().dir, 'oauth_creds.json'));
}
function isMarkedRetired(credPath: string): boolean {
  return retiredCredsMtime !== null && fileMtime(credPath) === retiredCredsMtime;
}

const INSTALL_CMD = 'npm i -g @google/gemini-cli';
const LOGIN_CMD = 'gemini   (실행 후 "Login with Google" 선택)';
/**
 * 헤드리스 Linux: gemini-cli 는 DISPLAY/WAYLAND_DISPLAY 가 없으면 브라우저를 열지 않고 수동 인증으로 전환한다
 * (주소 출력 → "Enter the authorization code:" 입력. gemini-cli 0.73 번들의 shouldAttemptBrowserLaunch 로 확인).
 * 숨김 실행에서는 코드를 입력할 방법이 없으므로 SSH 에서 직접 실행하도록 안내한다.
 */
const SSH_LOGIN_CMD = 'gemini   (실행 후 "Login with Google" 선택 → 출력된 주소를 내 PC 브라우저에서 열고, 받은 인증 코드를 붙여 넣기)';
const loginCmd = () => (isHeadlessServer() ? SSH_LOGIN_CMD : LOGIN_CMD);
const headlessLogin = () =>
  headlessLoginMessage(
    'Gemini',
    'gemini',
    '"Login with Google" 을 고르고(API 키/Vertex 선택 금지 — 요금 부과) 출력된 주소를 내 PC 브라우저에서 연 뒤, 받은 인증 코드를 SSH 터미널에 붙여 넣으세요. 끝나면 /quit 로 종료.',
  );

/**
 * 로그인 상태: CLI를 실행하지 않고(기동 15~20초) 로컬 파일만 본다. 토큰 내용은 읽지 않는다.
 *  - ~/.gemini/settings.json 의 security.auth.selectedType (구버전: selectedAuthType) — 헤드리스 모드는 이 값이 없으면
 *    "Please set an Auth method" 로 실패한다.
 *  - oauth-personal 이면 ~/.gemini/oauth_creds.json 존재 여부 (GEMINI_FORCE_ENCRYPTED_FILE_STORAGE=true 면 키체인 → unknown).
 * 홈 디렉터리는 CLI와 같게 GEMINI_CLI_HOME 우선.
 * 한계: 리프레시 토큰이 폐기/만료돼도 파일이 남아 있으면 ok 로 보인다 → send()에서 인증 오류로 드러남.
 */
async function geminiSetup(): Promise<AgentSetup> {
  const cmd = resolve();
  const base = { canLogin: !isHeadlessServer(), canInstall: true, loginCommand: loginCmd(), installCommand: INSTALL_CMD };
  if (!cmd) return { installed: false, auth: 'unknown', ...base };
  if (!packageVersion(cmd) && process.platform === 'win32' && !cmd.file.toLowerCase().endsWith('.exe')) {
    // node 스크립트가 아닌데 실행 파일도 아니면 설치 상태가 애매함
    return { installed: true, auth: 'unknown', ...base };
  }
  const { dir, configured } = geminiAuthConfig();
  let selected = configured;
  const paid = paidApiEnabled();
  if (!selected) {
    if (paid && process.env.GEMINI_API_KEY) return { installed: true, auth: 'ok', authDetail: 'API 키 (종량제 과금)', ...base };
    // 설정 파일에 방식이 없으면 서버가 GOOGLE_GENAI_USE_GCA=true 로 실행하므로 Google 로그인으로 간주
    selected = 'oauth-personal';
  }
  switch (selected) {
    case 'oauth-personal': {
      if (process.env.GEMINI_FORCE_ENCRYPTED_FILE_STORAGE === 'true') return { installed: true, auth: 'unknown', authDetail: 'Google 계정 (키체인 저장)', ...base };
      const credPath = path.join(dir, 'oauth_creds.json');
      const has = existsSync(credPath);
      if (has && isMarkedRetired(credPath)) return { installed: true, auth: 'needed', authDetail: RETIRED_DETAIL, ...base };
      return has
        ? { installed: true, auth: 'ok', authDetail: 'Google 계정 로그인', ...base }
        : { installed: true, auth: 'needed', authDetail: 'Google 로그인 정보 없음', ...base };
    }
    case 'gemini-api-key':
      return paid && (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)
        ? { installed: true, auth: 'ok', authDetail: 'API 키 (종량제 과금)', ...base }
        : { installed: true, auth: 'needed', authDetail: 'API 키 방식으로 설정됨 — 유료 API 꺼짐, Google 로그인으로 바꾸세요', ...base };
    case 'vertex-ai':
      return paid
        ? { installed: true, auth: 'unknown', authDetail: 'Vertex AI (종량제 과금)', ...base }
        : { installed: true, auth: 'needed', authDetail: 'Vertex AI 방식으로 설정됨 — 유료 API 꺼짐, Google 로그인으로 바꾸세요', ...base };
    default:
      return { installed: true, auth: 'unknown', authDetail: `인증 방식: ${selected.replace(/[^\w.-]/g, '').slice(0, 40)}`, ...base };
  }
}

export const geminiAdapter: AgentAdapter = {
  id: 'gemini',
  name: 'Gemini',
  provider: 'google',
  kind: 'cli',
  color: '#4285f4',

  async checkAvailability(): Promise<Availability> {
    const s = await geminiSetup();
    // 개인 계정 거부가 확인된 경우 "로그인 버튼을 누르세요"는 해결책이 아니므로 별도 안내
    if (s.authDetail === RETIRED_DETAIL) return { available: false, reason: `Gemini 사용 불가 — ${RETIRED_DETAIL}` };
    return availabilityFromSetup(s, 'Gemini');
  },

  checkSetup: () => geminiSetup(),

  async startLogin(): Promise<SetupLaunchResult> {
    // gemini-cli 에는 별도 login 하위 명령이 없다: 대화형으로 실행하면 첫 실행 시 인증 선택 화면이 뜬다.
    // 홈 폴더에서 실행하면 "폴더 신뢰" 대화상자가 먼저 떠서 혼란스러웠다 → 빈 임시 폴더 + --skip-trust,
    // GOOGLE_GENAI_USE_GCA=true 로 Google 로그인을 기본 방식으로 지정.
    if (isHeadlessServer()) return { started: false, message: headlessLogin() };
    const cmd = resolve();
    const c = cmd && commandFor(cmd, ['--skip-trust']);
    if (!c) return { started: false, message: `Gemini CLI를 찾을 수 없습니다. 먼저 설치하세요: ${INSTALL_CMD}` };
    const cwd = path.join(os.tmpdir(), 'aiagent-gemini-login');
    try {
      mkdirSync(cwd, { recursive: true });
    } catch {
      /* 무시 */
    }
    return guardedLaunch(
      'gemini-login',
      {
        title: 'Gemini 로그인',
        ...c,
        cwd,
        env: geminiEnv({ forLogin: true }),
        note: '인증 방식에서 "Login with Google"을 고르세요 (API 키/Vertex 는 요금이 부과될 수 있음). 로그인 후 /quit 로 종료.',
      },
      '새 창에서 Gemini CLI를 실행했습니다. 기동에 20초쯤 걸릴 수 있습니다. 인증 방식에서 "Login with Google"을 선택하고(API 키 선택 금지 — 요금 부과) 브라우저에서 로그인한 뒤, 창에서 /quit 를 입력해 종료하고 상태를 새로고침하세요.',
      'Gemini 로그인 창이 이미 열려 있습니다. 그 창에서 진행하세요 (30초 뒤 다시 열 수 있습니다).',
    );
  },

  /**
   * 창 없는 로그인 (gemini-cli 에는 login 하위 명령이 없음):
   *   GOOGLE_GENAI_USE_GCA=true 로 "Login with Google" 을 지정하고 헤드리스(-p)로 실행하면, 저장된 자격 증명이 없을 때
   *   CLI 가 "Opening authentication page in your browser. Do you want to continue? [Y/n]" 를 stdin 으로 묻는다 → "y" 응답.
   *   그러면 localhost 콜백 서버를 띄우고 기본 브라우저로 Google 로그인 페이지를 연다. 로그인되면 ~/.gemini/oauth_creds.json
   *   이 저장되고, 이어서 아주 짧은 프롬프트 1회("OK")를 실행한 뒤 종료한다 (무료 Google 로그인 기준 비용 없음).
   *   사용자 settings.json 은 건드리지 않는다. 헤드리스에서는 주소가 출력되지 않아 url 은 보통 비어 있다.
   */
  runLogin(onUpdate, signal): Promise<SetupOutcome> {
    return exclusive('gemini', 'Gemini 로그인/설치가 이미 진행 중입니다.', async () => {
      if (isHeadlessServer()) return { ok: false, message: headlessLogin() };
      const cmd = resolve();
      const c = cmd && commandFor(cmd, ['-p', 'Reply with exactly: OK', '--skip-trust', '--output-format', 'text']);
      if (!c) return { ok: false, message: `Gemini CLI가 설치되어 있지 않습니다. 먼저 설치하세요 (${INSTALL_CMD}).` };
      const { dir, configured } = geminiAuthConfig();
      if (configured && configured !== 'oauth-personal') {
        return {
          ok: false,
          message: `Gemini 설정(~/.gemini/settings.json)의 인증 방식이 '${configured.replace(/[^\w.-]/g, '')}' 로 지정돼 있어 자동 로그인을 할 수 없습니다. 터미널 모드에서 /auth 로 "Login with Google" 로 바꾸세요.`,
        };
      }
      const credPath = path.join(dir, 'oauth_creds.json');
      const before = fileMtime(credPath);
      const cwd = path.join(os.tmpdir(), 'aiagent-gemini-login');
      try {
        mkdirSync(cwd, { recursive: true });
      } catch {
        /* 무시 */
      }
      onUpdate({ message: 'Gemini CLI 시작 중… 곧 브라우저에 Google 로그인 페이지가 열립니다. "Login with Google" 계정으로 로그인하세요.' });
      const r = await runHidden(
        { ...c, cwd, env: geminiEnv({ forLogin: true }), stdinText: 'y\n', urlHosts: ['accounts.google.com'] },
        (u) => onUpdate(u.url ? { ...u, message: '열린 브라우저에서 Google 계정으로 로그인하세요. 탭이 안 열렸으면 아래 링크를 여세요.' } : u),
        signal,
      );
      const common = commonFailure(r, 'Gemini 로그인');
      if (common) return common;
      const credsUpdated = fileMtime(credPath) !== before && existsSync(credPath);
      if (RETIRED_RE.test(r.log)) {
        markRetired();
        return { ok: false, message: (credsUpdated ? 'Google 로그인은 완료됐지만 사용할 수 없습니다: ' : '') + RETIRED_MSG };
      }
      if (r.code === 0) return { ok: true, message: 'Gemini 로그인 완료 (Google 계정).' };
      if (credsUpdated) return { ok: false, message: `Google 로그인은 저장됐지만 확인 요청이 실패했습니다 (종료 코드 ${r.code}). 로그를 확인하세요.` };
      if (/manual authorization is required|no_browser|failed to open browser/i.test(r.log)) {
        return { ok: false, message: '브라우저를 열 수 없어 Gemini 로그인을 진행하지 못했습니다. 터미널 모드로 시도하세요.' };
      }
      return { ok: false, message: `Gemini 로그인 실패 (종료 코드 ${r.code}). 로그를 확인하거나 터미널 모드로 시도하세요.` };
    });
  },

  runInstall(onUpdate, signal): Promise<SetupOutcome> {
    return exclusive('gemini', 'Gemini 로그인/설치가 이미 진행 중입니다.', async () => {
      const c = npmGlobalInstall('@google/gemini-cli');
      if (!c) return { ok: false, message: `npm 을 찾을 수 없습니다. 터미널에서 직접 실행하세요: ${INSTALL_CMD}` };
      onUpdate({ message: 'Gemini CLI 설치 중 (npm i -g @google/gemini-cli)…' });
      const r = await runHidden({ ...c, env: geminiEnv() }, onUpdate, signal);
      const common = commonFailure(r, 'Gemini 설치');
      if (common) return common;
      if (r.code === 0 && resolve()) return { ok: true, message: 'Gemini CLI 설치 완료. 이제 로그인하세요.' };
      return { ok: false, message: installFailureMessage(r.log, 'Gemini 설치') };
    });
  },

  async startInstall(): Promise<SetupLaunchResult> {
    const c = npmGlobalInstall('@google/gemini-cli');
    if (!c) return { started: false, message: `npm을 찾을 수 없습니다. 터미널에서 직접 실행하세요: ${INSTALL_CMD}` };
    return guardedLaunch(
      'gemini-install',
      { title: 'Gemini CLI 설치', ...c },
      '새 창에서 Gemini CLI 설치(npm i -g @google/gemini-cli)를 시작했습니다. "완료"가 보이면 창을 닫고 로그인 버튼을 누르세요.',
      'Gemini 설치 창이 이미 열려 있습니다.',
    );
  },

  async *send(req: AgentRequest): AsyncIterable<AgentChunk> {
    const cmd = resolve();
    if (!cmd) throw new Error('Gemini CLI(gemini)를 찾을 수 없습니다. `npm i -g @google/gemini-cli`로 설치하세요.');

    // --skip-trust: 방마다 만든 빈 작업 폴더를 이번 세션에 한해 신뢰 (0.73 의 폴더 신뢰 기능 대응)
    const args = ['-p', 'Respond to the conversation above as instructed.', '--output-format', 'stream-json', '--skip-trust'];
    if (req.model) args.push('-m', req.model);

    const limit = timeoutMs();
    const run = runCli({
      cmd,
      args,
      cwd: req.workdir,
      input: buildCliPrompt(req, { includeSystem: true }),
      signal: req.signal,
      timeoutMs: limit,
      // 유료 플래그가 꺼져 있으면 API 키/Vertex 변수를 빼고, 설정에 방식이 없으면 Google 로그인 지정
      env: geminiEnv(),
    });

    const filter = createReplyFilter(req);
    let errorText = '';
    let gotResult = false;
    let resultOk = false;
    try {
      for await (const line of run.lines) {
        if (!line.startsWith('{')) continue;
        let ev: any;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev.type === 'message' && ev.role === 'assistant' && typeof ev.content === 'string') {
          const out = filter.push(ev.content);
          if (out) yield { type: 'text', delta: out };
        } else if (ev.type === 'error' && ev.severity === 'error') {
          errorText = String(ev.message ?? '');
        } else if (ev.type === 'result') {
          gotResult = true;
          resultOk = ev.status === 'success';
          if (!resultOk) errorText = String(ev.error?.message ?? errorText);
        }
      }
    } finally {
      run.kill();
    }
    const res = await run.done;
    if (req.signal.aborted || res.aborted) return;
    if (res.spawnError) throw friendlyError('Gemini', res.spawnError.message, HINTS);
    if (res.timedOut) throw friendlyError('Gemini', res.stderrTail, HINTS, { timedOut: true, timeoutMs: limit });
    if (!gotResult || !resultOk || (res.code !== 0 && res.code !== null)) {
      // 개인 계정 거부("This client is no longer supported for Gemini Code Assist for individuals …")는
      // 일반 인증 오류로 분류되면 "다시 로그인하세요"라는 잘못된 안내가 나가므로 먼저 따로 처리한다.
      // 이 메시지는 JSON 이 아닌 일반 텍스트로 stdout 에 찍힐 수도 있어 stdout 꼬리도 본다.
      const all = [errorText, res.stderrTail, res.stdoutTail].join('\n');
      if (RETIRED_RE.test(all)) {
        markRetired();
        throw friendlyError('Gemini', [errorText, res.stderrTail].filter(Boolean).join('\n') || all, {
          auth: RETIRED_MSG,
          quota: RETIRED_MSG,
          model: RETIRED_MSG,
          network: RETIRED_MSG,
          other: RETIRED_MSG,
        });
      }
      const codeNote = res.code != null && EXIT_CODES[res.code] ? `exit ${res.code} (${EXIT_CODES[res.code]})` : `exit ${res.code}`;
      throw friendlyError('Gemini', [errorText, res.stderrTail, codeNote].filter(Boolean).join('\n'), HINTS);
    }
    const rest = filter.flush();
    if (rest) yield { type: 'text', delta: rest };
  },
};
