/**
 * Antigravity CLI(agy) 어댑터 (kind 'cli', provider 'google').
 *
 * Gemini CLI가 개인 계정용 지원을 종료하고 Antigravity CLI로 이전된 뒤의 대체재.
 * 호출: agy --input-format stream-json --output-format stream-json --mode auto
 *        --disable-slash-commands   (프롬프트 1줄은 stdin NDJSON으로 전달)
 *   - stdin: {"event":"user","message":{"content":"<대화 전체 프롬프트>"}} 1줄.
 *     stdin을 닫으면 그 턴이 끝나고 result 이벤트 뒤 프로세스가 종료된다.
 *   - stdout NDJSON: init 1회 → step_update(text_delta) → result(status/response) 1회.
 *   - --mode auto: 작업 폴더에서 파일 수정과 안전한 명령 실행을 묻지 않고 한다(개발 작업 허용). plan 은 대화만 하는 모드.
 *   - 사용자 텍스트는 명령줄이 아니라 stdin(JSON)으로만 전달한다.
 *     (argv에는 고정 플래그와 --model 값만 들어간다.)
 */
import type { AgentAdapter, AgentChunk, AgentRequest, Availability, SetupOutcome } from './types';
import { commonFailure, exclusive, installFailureMessage, runHidden } from './setup-hidden';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCliPrompt, createReplyFilter } from './prompt';
import { classifyError, cliEnv, friendlyError, home, modelOptions, quickRun, resolveCommand, runCli, timeoutMs, type ResolvedCommand } from './cli-process';
import type { AgentSetup, SetupLaunchResult } from '../../../shared/protocol';
import { availabilityFromSetup, commandFor, guardedLaunch } from './setup';

const HINTS = {
  auth: 'Antigravity 로그인이 필요합니다. 터미널에서 `agy acp --login`을 실행해 Google 계정으로 로그인한 뒤 다시 시도하세요.',
  quota: 'Antigravity 사용량 한도에 도달했습니다. 잠시 후 다시 시도하세요.',
  model: 'Antigravity에서 이 모델을 사용할 수 없습니다. 에이전트 설정의 모델을 바꾸거나 비워 두세요.',
};

const IS_WIN = process.platform === 'win32';

/** agy 설정 폴더 (~/.gemini/antigravity-cli). 홈은 CLI와 같게 GEMINI_CLI_HOME 우선. */
function agyDir(): string {
  return path.join(process.env.GEMINI_CLI_HOME || os.homedir(), '.gemini', 'antigravity-cli');
}

/** agy OAuth 토큰 파일 (macOS/Linux 에서 로그인 시 저장됨). 내용물은 읽지 않는다. */
function tokenPath(): string {
  return path.join(agyDir(), 'antigravity-oauth-token');
}

/**
 * Windows 에서 로그인할 때 기록되는 인증 방식 파일 ({"methodId":"oauth-personal"}). 비밀 값은 없지만 읽지 않고 존재만 본다.
 * 로그아웃 시 지워지는지는 확인하지 못했으므로 단독으로 "로그인됨" 근거로 쓰지 않는다 (자격 증명 관리자 확인이 실패했을 때의 보조 단서).
 */
function authStatePath(): string {
  return path.join(agyDir(), 'cache', 'acp-auth-state.json');
}

/** Windows 자격 증명 관리자에 agy 가 저장하는 항목의 대상 이름 (`cmdkey /list` 에는 LegacyGeneric:target=gemini:antigravity 로 보임) */
const WIN_CRED_TARGET = 'gemini:antigravity';

/**
 * Windows: 자격 증명 관리자에 agy 토큰 항목이 있는지.
 * `cmdkey /list:gemini:antigravity` 를 셸 없이(windowsHide) 3초 제한으로 실행하고, 출력에서 대상 이름 줄만 찾는다.
 * cmdkey 는 암호를 출력하지 않으며(대상/유형/사용자만), 출력은 판정에만 쓰고 로그에 남기지 않는다.
 *  - 출력 예 (한국어): "gemini:antigravity에 대해 현재 저장된 자격 증명:" / "    대상: gemini:antigravity"
 *    (영어: "Currently stored credentials for gemini:antigravity:" / "    Target: gemini:antigravity")
 *    → 머리줄에도 대상 이름이 들어가므로 "<레이블>: [LegacyGeneric:target=]gemini:antigravity" 로 끝나는 줄만 인정한다.
 *    레이블은 언어마다 달라(코드 페이지도 OEM) 레이블 문자열 자체는 보지 않는다.
 *  - 항목이 없으면 "* NONE *" (한국어 "* 없음 *") 이고 종료 코드는 0.
 * 반환: true/false = 확인됨, null = cmdkey 실행 실패·시간 초과(판정 불가).
 */
async function hasWindowsCredential(): Promise<boolean | null> {
  const cmdkey = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmdkey.exe');
  if (!existsSync(cmdkey)) return null;
  const r = await quickRun({ file: cmdkey, prefixArgs: [], source: cmdkey }, [`/list:${WIN_CRED_TARGET}`], 3000);
  if (r.timedOut || r.code !== 0) return null;
  return /^[^\r\n]*:[ \t]*(?:LegacyGeneric:target=)?gemini:antigravity[ \t]*\r?$/im.test(r.stdout);
}

/**
 * 로그인 판정. 토큰 내용은 읽지 않는다.
 *  - 토큰 파일이 있으면 로그인됨 (macOS/Linux 의 저장 방식. Windows 에서도 있으면 인정).
 *  - Windows 는 토큰 파일을 만들지 않고 자격 증명 관리자에 저장한다 (agy 1.5.29 실측) → cmdkey 로 확인.
 *    cmdkey 가 정상 실행됐는데 항목이 없으면 로그인 필요 (acp-auth-state.json 이 남아 있어도: 로그아웃 시 삭제 여부 미확인).
 *    cmdkey 를 실행하지 못했으면 acp-auth-state.json 이 있을 때 'unknown'(일단 사용 가능, 실패하면 send 에서 인증 오류로 드러남),
 *    없으면 로그인 흔적이 전혀 없으므로 'needed'.
 */
async function loginState(): Promise<{ auth: AgentSetup['auth']; authDetail: string }> {
  if (existsSync(tokenPath())) return { auth: 'ok', authDetail: 'Google 계정 로그인' };
  if (!IS_WIN) return { auth: 'needed', authDetail: 'Google 로그인 정보 없음' };
  const cred = await hasWindowsCredential();
  if (cred === true) return { auth: 'ok', authDetail: 'Google 계정 로그인 (Windows 자격 증명 관리자)' };
  if (cred === false) return { auth: 'needed', authDetail: 'Google 로그인 정보 없음' };
  return existsSync(authStatePath())
    ? { auth: 'unknown', authDetail: '로그인 상태 확인 불가 (자격 증명 관리자 조회 실패)' }
    : { auth: 'needed', authDetail: 'Google 로그인 정보 없음' };
}

function resolve() {
  const local = process.env.LOCALAPPDATA;
  // Windows: 공식 install.ps1 기본 위치는 %LOCALAPPDATA%\agy\bin\agy.exe, ~/.local/bin/agy.exe 에 둔 경우도 있음.
  // (resolveFile 은 확장자 없는 경로가 실제로 있을 때만 .exe 형제를 보므로 .exe 경로를 직접 넣는다.)
  const extra = IS_WIN
    ? [path.join(home, '.local', 'bin', 'agy.exe'), local && path.join(local, 'agy', 'bin', 'agy.exe')]
    : [path.join(home, '.local', 'bin', 'agy')];
  return resolveCommand('agy', {
    envVar: 'AGY_CLI_PATH',
    extraCandidates: extra.filter((x): x is string => !!x),
  });
}

/** 공식 설치 스크립트: Windows 는 PowerShell 용 install.ps1 (관리자 권한 불필요, %LOCALAPPDATA%\agy\bin), install.sh 는 macOS/Linux 전용. */
const INSTALL_PS = 'irm https://antigravity.google/cli/install.ps1 | iex';
const INSTALL_SH_URL = 'https://antigravity.google/cli/install.sh';
const INSTALL_CMD = IS_WIN ? `PowerShell: ${INSTALL_PS}` : `curl -fsSL ${INSTALL_SH_URL} | bash`;
const LOGIN_CMD = 'agy acp --login';

function powershellPath(): string {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** 숨김 설치 명령 (Windows, claude.ts 의 installSpec 과 같은 방식: 셸 문자열 아님, 고정 인자 배열) */
function installSpecWin(): { file: string; args: string[] } {
  return {
    file: powershellPath(),
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' + INSTALL_PS],
  };
}

async function antigravitySetup(): Promise<AgentSetup> {
  const cmd = resolve();
  const base = { canLogin: true, canInstall: true, loginCommand: LOGIN_CMD, installCommand: INSTALL_CMD };
  if (!cmd) return { installed: false, auth: 'unknown', ...base };
  return { installed: true, ...(await loginState()), ...base };
}

/** agy --effort 값 (공식 CLI 문서 기준. 모델에 따라 일부만 지원하며, 거부되면 send 가 강도 없이 다시 시도한다) */
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
/** 기본 추론 강도: medium. AGY_EFFORT 로 바꾸고, off 면 넘기지 않는다(agy 자체 설정). 대시보드에서 고른 값이 우선한다. */
function defaultEffort(): string | undefined {
  const v = (process.env.AGY_EFFORT?.trim() || 'medium').toLowerCase();
  return EFFORTS.includes(v) ? v : undefined;
}

export const antigravityAdapter: AgentAdapter = {
  id: 'antigravity',
  name: 'Antigravity',
  // 기본 모델은 두지 않는다(agy 자체 설정). 아래 이름은 사용자가 말한 "Gemini 4 Neon" 의 추정 표기라서,
  // agy 가 거부하면 send 가 모델 지정 없이 한 번 다시 시도한다. 다른 이름은 .env 의 AGY_MODELS 로 추가.
  modelOptions: modelOptions(['gemini-4-neon'], 'AGY_MODELS'),
  effortOptions: EFFORTS,
  defaultEffort: defaultEffort(),
  provider: 'google',
  kind: 'cli',
  color: '#7c3aed',
  aliases: ['agy'],

  async checkAvailability(): Promise<Availability> {
    return availabilityFromSetup(await antigravitySetup(), 'Antigravity');
  },

  checkSetup: () => antigravitySetup(),

  async startLogin(): Promise<SetupLaunchResult> {
    const cmd = resolve();
    const c = cmd && commandFor(cmd, ['acp', '--login']);
    if (!c) return { started: false, message: `Antigravity CLI를 찾을 수 없습니다. 먼저 설치하세요: ${INSTALL_CMD}` };
    return guardedLaunch(
      'antigravity-login',
      {
        title: 'Antigravity 로그인',
        ...c,
        cwd: os.tmpdir(),
        note: '브라우저에서 Google 계정으로 로그인한 뒤, 화면에 나온 인증 코드를 터미널에 붙여넣으세요.',
      },
      '새 창에서 Antigravity 로그인을 시작했습니다. 브라우저에서 Google 계정으로 로그인하고, 나온 인증 코드를 창에 붙여넣으세요.',
      'Antigravity 로그인 창이 이미 열려 있습니다. 그 창에서 진행하세요 (30초 뒤 다시 열 수 있습니다).',
    );
  },

  /**
   * 창 없는 로그인: `agy acp --login`은 브라우저 로그인 뒤 인증 코드를 stdin으로
   * 붙여넣어야 끝나는데, 대시보드에는 코드를 전달할 입력란이 없다.
   * 그래서 여기서는 로그인 주소까지만 보여 주고, 코드는 터미널에서 직접
   * `agy acp --login`으로 붙여넣도록 안내한다.
   */
  runLogin(onUpdate, signal): Promise<SetupOutcome> {
    return exclusive('antigravity', 'Antigravity 로그인/설치가 이미 진행 중입니다.', async () => {
      const cmd = resolve();
      const c = cmd && commandFor(cmd, ['acp', '--login']);
      if (!c) return { ok: false, message: `Antigravity CLI가 설치되어 있지 않습니다. 먼저 설치하세요 (${INSTALL_CMD}).` };
      onUpdate({ message: 'Antigravity 로그인 주소를 여는 중… 브라우저에서 Google 계정으로 로그인하세요.' });
      const r = await runHidden(
        { ...c, cwd: os.tmpdir(), env: cliEnv([]), urlHosts: ['accounts.google.com'] },
        (u) =>
          onUpdate(
            u.url
              ? { ...u, message: '열린 브라우저에서 Google 계정으로 로그인하세요. 탭이 안 열렸으면 아래 링크를 여세요.' }
              : u,
          ),
        signal,
      );
      const common = commonFailure(r, 'Antigravity 로그인');
      if (common) return common;
      // Windows 는 토큰 파일 대신 자격 증명 관리자에 저장하므로 checkSetup 과 같은 판정을 쓴다 ('unknown' 은 완료로 보지 않음).
      if ((await loginState()).auth === 'ok') return { ok: true, message: 'Antigravity 로그인 완료 (Google 계정).' };
      return {
        ok: false,
        message:
          '대시보드에서는 Antigravity 인증 코드를 입력할 방법이 없어 로그인을 마칠 수 없습니다. ' +
          '터미널에서 `agy acp --login`을 실행해 브라우저에서 로그인한 뒤 나온 코드를 붙여넣으세요.',
      };
    });
  },

  /**
   * 창 없는 설치.
   *  - Windows: 공식 PowerShell 설치 스크립트 (install.ps1, %LOCALAPPDATA%\agy\bin\agy.exe). install.sh 는 Windows 에서
   *    "Unsupported operating system" 으로 끝나므로 쓰지 않는다.
   *  - macOS/Linux: install.sh 를 임시 파일로 받아 bash 로 실행.
   * 설치 후 resolve() 로 실행 파일을 찾을 수 있어야 완료로 본다.
   */
  runInstall(onUpdate, signal): Promise<SetupOutcome> {
    return exclusive('antigravity', 'Antigravity 로그인/설치가 이미 진행 중입니다.', async () => {
      if (IS_WIN) {
        onUpdate({ message: 'Antigravity CLI 설치 중 (공식 PowerShell 설치 스크립트)…' });
        const r = await runHidden({ ...installSpecWin(), cwd: os.tmpdir(), env: cliEnv([]) }, onUpdate, signal);
        const common = commonFailure(r, 'Antigravity 설치');
        if (common) return common;
        if (r.code === 0 && resolve()) return { ok: true, message: 'Antigravity CLI 설치 완료. 이제 로그인하세요.' };
        if (r.code === 0) return { ok: false, message: '설치 스크립트는 끝났지만 agy.exe 를 찾지 못했습니다. 서버를 재시작하거나 AGY_CLI_PATH 에 agy.exe 경로를 지정하세요.' };
        return { ok: false, message: installFailureMessage(r.log, 'Antigravity 설치') };
      }
      const scriptPath = path.join(os.tmpdir(), 'aiagent-agy-install.sh');
      onUpdate({ message: 'Antigravity 공식 설치 스크립트를 받는 중…' });
      const dl = await runHidden(
        { file: 'curl', args: ['-fsSL', INSTALL_SH_URL, '-o', scriptPath], cwd: os.tmpdir() },
        onUpdate,
        signal,
      );
      const commonDl = commonFailure(dl, 'Antigravity 설치 스크립트 다운로드');
      if (commonDl) return commonDl;
      if (dl.code !== 0) return { ok: false, message: installFailureMessage(dl.log, 'Antigravity 설치 스크립트 다운로드') };
      onUpdate({ message: 'Antigravity CLI 설치 중…' });
      const r = await runHidden({ file: 'bash', args: [scriptPath], cwd: os.tmpdir() }, onUpdate, signal);
      const common = commonFailure(r, 'Antigravity 설치');
      if (common) return common;
      if (r.code === 0 && resolve()) return { ok: true, message: 'Antigravity CLI 설치 완료. 이제 로그인하세요.' };
      return { ok: false, message: installFailureMessage(r.log, 'Antigravity 설치') };
    });
  },

  /**
   * 새 창 설치 (claude.ts 와 같은 방식). 새 창은 Windows 에서만 열 수 있다.
   * 이전 구현은 install.sh 를 내려받기(curl -o)만 하고 실행하지 않았다 → Windows 는 install.ps1 실행으로 바꾸고,
   * 그 밖의 OS 는 창을 열 수 없으므로 터미널에서 실행할 전체 설치 명령을 안내한다.
   */
  async startInstall(): Promise<SetupLaunchResult> {
    if (!IS_WIN) {
      return { started: false, message: `이 서버에서는 새 터미널 창을 열 수 없습니다. 서버 터미널(SSH)에서 직접 실행하거나 백그라운드 설치를 사용하세요: ${INSTALL_CMD}` };
    }
    return guardedLaunch(
      'antigravity-install',
      { title: 'Antigravity 설치', file: powershellPath(), args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', INSTALL_PS] },
      `새 창에서 Antigravity CLI 공식 설치 스크립트(${INSTALL_PS})를 실행했습니다. "완료"가 보이면 창을 닫고 로그인 버튼을 누르세요.`,
      'Antigravity 설치 창이 이미 열려 있습니다.',
    );
  },

  async *send(req: AgentRequest): AsyncIterable<AgentChunk> {
    const cmd = resolve();
    if (!cmd) throw new Error(`Antigravity CLI(agy)를 찾을 수 없습니다. \`${INSTALL_CMD}\`로 설치하세요.`);

    // agy 가 추론 강도나 모델을 거부하면(버전·모델·계정에 따라 다름) 그 옵션을 빼고 다시 시도한다:
    // (모델+강도) → 강도 거부 시 (모델만) → 모델 거부 시 (옵션 없음, agy 기본 설정).
    let model = req.model;
    let effort = req.effort && EFFORTS.includes(req.effort) ? req.effort : undefined;
    for (;;) {
      let yielded = false;
      try {
        for await (const chunk of runOnce(cmd, req, model, effort)) {
          yielded = true;
          yield chunk;
        }
        return;
      } catch (e) {
        if (!(e instanceof OptionRejected)) throw e;
        if (yielded || req.signal.aborted) throw e.cause;
        if (e.kind === 'effort' && effort) {
          console.warn(`[antigravity] 추론 강도 '${effort}' 을(를) 쓸 수 없어 강도 지정 없이 다시 시도합니다.`);
          effort = undefined;
        } else if (model) {
          console.warn(`[antigravity] 모델 '${model}' 을(를) 쓸 수 없어 agy 기본 모델로 다시 시도합니다.`);
          model = undefined;
          effort = undefined;
        } else {
          throw e.cause;
        }
      }
    }
  },
};

/** agy 가 --model 또는 --effort 값을 거부해 실패했음을 알리는 내부 표시. cause 가 사용자에게 보여 줄 오류다. */
class OptionRejected extends Error {
  constructor(
    public kind: 'model' | 'effort',
    public override cause: Error,
  ) {
    super(cause.message);
  }
}

/** 추론 강도를 못 받는 경우: 값이 그 모델에 없거나(Invalid effort …), 옛 버전이라 --effort 플래그 자체를 모르는 경우 */
const EFFORT_REJECTED = /effort|unknown (option|flag|argument)|unrecognized (option|flag|argument)|unexpected argument/i;

async function* runOnce(
  cmd: ResolvedCommand,
  req: AgentRequest,
  model: string | undefined,
  effort: string | undefined,
): AsyncGenerator<AgentChunk> {
  {
    const prompt = buildCliPrompt(req, { includeSystem: true });
    const input = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
    const args = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      // 개발 모드: auto = 파일 수정과 안전한 명령을 묻지 않고 실행. 대화 모드: plan = 대화만.
      '--mode',
      req.dev ? 'auto' : 'plan',
      '--disable-slash-commands',
    ];
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);

    const run = runCli({
      cmd,
      args,
      cwd: req.workdir,
      input,
      signal: req.signal,
      timeoutMs: timeoutMs(),
      env: { ...cliEnv([]), AGY_CLI_DISABLE_AUTO_UPDATE: '1' },
    });

    const filter = createReplyFilter(req);
    let gotResult = false;
    let resultOk = false;
    let errorText = '';
    try {
      for await (const line of run.lines) {
        let ev: any;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev.event === 'step_update') {
          const d = ev.step_update ?? {};
          if (d.step_type === 'agent_response' && typeof d.text_delta === 'string') {
            const out = filter.push(d.text_delta);
            if (out) yield { type: 'text', delta: out };
          } else if (d.step_type === 'tool' && d.tool_info?.error) {
            errorText = String(d.tool_info.error.message ?? errorText);
          }
        } else if (ev.event === 'result') {
          gotResult = true;
          resultOk = ev.result?.status === 'SUCCESS';
          if (!resultOk) errorText = String(ev.result?.error ?? errorText);
        }
      }
    } finally {
      run.kill();
    }
    const res = await run.done;
    if (req.signal.aborted || res.aborted) return;
    if (res.spawnError) throw friendlyError('Antigravity', res.spawnError.message, HINTS);
    if (!gotResult || !resultOk || (res.code !== 0 && res.code !== null)) {
      const detail = [errorText, res.stderrTail, res.code != null ? `exit ${res.code}` : ''].filter(Boolean).join('\n');
      const err = friendlyError('Antigravity', detail, HINTS, { timedOut: res.timedOut, timeoutMs: timeoutMs() });
      if (res.timedOut) throw err;
      if (effort && EFFORT_REJECTED.test(detail)) throw new OptionRejected('effort', err);
      if (classifyError(detail) === 'model') throw new OptionRejected('model', err);
      throw err;
    }
    const rest = filter.flush();
    if (rest) yield { type: 'text', delta: rest };
  }
}
