/**
 * Claude Code CLI 어댑터 (kind 'cli', provider 'anthropic').
 *
 * 호출: claude -p --output-format stream-json --verbose --include-partial-messages
 *              --permission-mode acceptEdits --tools Read,Grep,Glob,Edit,Write,Bash --allowedTools Bash --strict-mcp-config
 *              --no-session-persistence --disable-slash-commands
 *              --system-prompt <방 규칙> [--model <model>] [--effort <level>]        (대화 기록은 stdin)
 *   - -p(print) = 비대화형 1회 실행. dontAsk = 미리 허용되지 않은 도구는 묻지 않고 거부.
 *   - 개발 작업 허용: 작업 폴더 안 파일 수정(acceptEdits)과 명령 실행(Bash). bypassPermissions 류 플래그는 쓰지 않는다.
 *   - --system-prompt 로 코딩 에이전트 기본 프롬프트를 단체 채팅 규칙으로 대체.
 *   - stream_event(content_block_delta/text_delta)로 토큰 단위 스트리밍.
 *
 * 탐색 순서: CLAUDE_CLI_PATH → PATH(claude.exe/.cmd) → %USERPROFILE%\.local\bin\claude.exe
 *           → %APPDATA%\npm\claude.cmd → ~/.claude/local/…
 * 자식 프로세스 env에서 ANTHROPIC_API_KEY/ANTHROPIC_AUTH_TOKEN은 제거한다(.env의 API 키로 몰래 과금되지 않게,
 * CLI 로그인 사용). ENABLE_PAID_API_AGENTS=1 이면 유지.
 */
import path from 'node:path';
import type { AgentAdapter, AgentChunk, AgentRequest, Availability, SetupOutcome } from './types';
import { commonFailure, exclusive, installFailureMessage, runHidden } from './setup-hidden';
import { buildCliPrompt, buildSystemPrompt, createReplyFilter } from './prompt';
import { cliEnv, friendlyError, home, modelOptions, quickRun, resolveCommand, runCli, timeoutMs } from './cli-process';
import type { AgentSetup, SetupLaunchResult } from '../../../shared/protocol';
import { availabilityFromSetup, commandFor, guardedLaunch, headlessLoginMessage, isHeadlessServer } from './setup';

const INSTALL_HINT =
  process.platform === 'win32'
    ? 'Claude Code CLI(claude)를 찾을 수 없습니다. PowerShell에서 `irm https://claude.ai/install.ps1 | iex` 또는 `npm i -g @anthropic-ai/claude-code`로 설치한 뒤 `claude`를 한 번 실행해 로그인하세요. 다른 위치에 설치했다면 CLAUDE_CLI_PATH에 claude.exe 경로를 지정하세요.'
    : 'Claude Code CLI(claude)를 찾을 수 없습니다. 서버 터미널에서 `curl -fsSL https://claude.ai/install.sh | bash` 로 설치하고 `claude auth login --claudeai` 로 로그인하세요. 다른 위치에 설치했다면 CLAUDE_CLI_PATH에 실행 파일 경로를 지정하세요.';

const HINTS = {
  auth: isHeadlessServer()
    ? 'Claude Code 로그인이 필요합니다. 서버에 SSH 로 접속해 `claude auth login --claudeai` 를 실행한 뒤 다시 시도하세요.'
    : 'Claude Code 로그인이 필요합니다. 에이전트 목록의 로그인 버튼을 누르거나 터미널에서 `claude auth login --claudeai`를 실행한 뒤 다시 시도하세요.',
  quota: 'Claude 사용량 한도에 도달했습니다. 한도가 초기화된 뒤 다시 시도하거나 요금제를 확인하세요.',
  model: 'Claude Code에서 이 모델을 사용할 수 없습니다. 에이전트 설정의 모델(예: sonnet, opus, claude-sonnet-5-5)을 확인하세요.',
};

function resolve() {
  const isWin = process.platform === 'win32';
  const appdata = process.env.APPDATA;
  const local = process.env.LOCALAPPDATA;
  const extra = isWin
    ? [
        path.join(home, '.local', 'bin', 'claude.exe'),
        appdata && path.join(appdata, 'npm', 'claude.cmd'),
        path.join(home, '.claude', 'local', 'claude.exe'),
        path.join(home, '.claude', 'local', 'claude.cmd'),
        path.join(home, '.claude', 'local', 'node_modules', '.bin', 'claude.cmd'),
        local && path.join(local, 'Programs', 'claude', 'claude.exe'),
      ]
    : [
        // 공식 설치 스크립트(install.sh)는 ~/.local/bin/claude. 나머지 공통 위치(~/.npm-global/bin, nvm, /usr/local/bin …)는
        // resolveCommand 가 POSIX 기본 후보(posixBinDirs)로 찾는다.
        path.join(home, '.local', 'bin', 'claude'),
        path.join(home, '.claude', 'local', 'claude'),
      ];
  return resolveCommand('claude', { envVar: 'CLAUDE_CLI_PATH', extraCandidates: extra.filter((x): x is string => !!x) });
}

function childEnv(): NodeJS.ProcessEnv {
  // 이 서버가 Claude Code 세션 안에서 실행된 경우 중첩 실행 표식을 지운다.
  // API 키/토큰은 ENABLE_PAID_API_AGENTS=1 일 때만 전달 (그 외엔 CLI 로그인 = 구독만 사용).
  return cliEnv(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'], ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT']);
}

/** 공식 네이티브 설치 스크립트 (npm 설치보다 권장되는 방식, ~/.local/bin/claude.exe 에 설치됨) */
const INSTALL_PS = 'irm https://claude.ai/install.ps1 | iex';
const INSTALL_CMD = process.platform === 'win32' ? `PowerShell: ${INSTALL_PS}` : 'curl -fsSL https://claude.ai/install.sh | bash';
const LOGIN_CMD = 'claude auth login --claudeai';
/**
 * 헤드리스 서버: SSH 터미널에서 같은 명령을 실행하면 로그인 주소가 출력된다. 내 PC 브라우저에서 열어 로그인하고,
 * 페이지에 코드가 표시되면 터미널의 "Paste code here if prompted" 에 붙여 넣는다.
 * (플래그는 claude 2.1.x 의 `claude auth login --help` 로 확인: --claudeai = 구독, --console = API 과금 → 쓰지 않음.)
 */
const headlessLogin = () =>
  headlessLoginMessage(
    'Claude',
    LOGIN_CMD,
    '출력된 주소를 내 PC 브라우저에서 열어 claude.ai 구독 계정으로 로그인하고, 코드가 표시되면 SSH 터미널에 붙여 넣으세요 (Console/API 로그인은 요금 부과).',
  );

/** 숨김 설치 명령 (셸 문자열 아님: powershell.exe 에 고정 인자 배열로 전달) */
export function installSpec(): { file: string; args: string[] } {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return { file: ps, args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' + INSTALL_PS] };
}

/**
 * 로그인 상태: `claude auth status --json` (모델 호출 없음, ~0.2초). loggedIn/authMethod/apiProvider 만 해석하고
 * 이메일 등은 돌려주지 않는다. 자식 env 에서 API 키는 제거(유료 플래그 꺼짐 시)하므로 send() 와 같은 조건으로 판정.
 * 한계: 구버전 CLI(auth 하위 명령 없음)는 unknown. OAuth 토큰이 서버측에서 폐기된 경우 loggedIn:true 로 보일 수 있음.
 */
async function claudeSetup(): Promise<AgentSetup> {
  const cmd = resolve();
  const base = { canLogin: !isHeadlessServer(), canInstall: process.platform === 'win32', loginCommand: LOGIN_CMD, installCommand: INSTALL_CMD };
  if (!cmd) return { installed: false, auth: 'unknown', ...base };
  if (cmd.viaCmd) base.canLogin = false;
  const s = await quickRun(cmd, ['auth', 'status', '--json'], 5000, childEnv());
  let st: { loggedIn?: unknown; authMethod?: unknown; apiProvider?: unknown } | undefined;
  try {
    const m = s.stdout.match(/\{[\s\S]*\}/);
    st = m ? JSON.parse(m[0]) : undefined;
  } catch {
    st = undefined;
  }
  if (!st || typeof st.loggedIn !== 'boolean') return { installed: true, auth: 'unknown', authDetail: '상태 확인 불가 (CLI 버전 확인)', ...base };
  if (!st.loggedIn) return { installed: true, auth: 'needed', ...base };
  const method = String(st.authMethod ?? '');
  const provider = String(st.apiProvider ?? 'firstParty');
  let detail = '로그인됨';
  if (provider !== 'firstParty') detail = `${provider.replace(/[^\w-]/g, '').slice(0, 20)} 경유 (종량제 과금)`;
  else if (/claude\.?ai|subscription|pro|max/i.test(method)) detail = 'Claude 구독 로그인';
  else if (/console|api|key/i.test(method)) detail = 'Console/API 키 로그인 (종량제 과금)';
  return { installed: true, auth: 'ok', authDetail: detail, ...base };
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** 기본 추론 강도: medium. CLAUDE_EFFORT 로 바꾸고, off 면 플래그를 넘기지 않는다(Claude Code 기본값). 대시보드에서 고른 값이 우선한다. */
function defaultEffort(): string | undefined {
  const v = (process.env.CLAUDE_EFFORT?.trim() || 'medium').toLowerCase();
  return EFFORTS.includes(v) ? v : undefined;
}

export const claudeAdapter: AgentAdapter = {
  id: 'claude',
  name: 'Claude',
  provider: 'anthropic',
  kind: 'cli',
  defaultModel: 'claude-opus-5-5',
  modelOptions: modelOptions(['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'], 'CLAUDE_MODELS'),
  effortOptions: EFFORTS,
  defaultEffort: defaultEffort(),
  color: '#d97757',

  async checkAvailability(): Promise<Availability> {
    return availabilityFromSetup(await claudeSetup(), 'Claude Code');
  },

  checkSetup: () => claudeSetup(),

  async startLogin(): Promise<SetupLaunchResult> {
    if (isHeadlessServer()) return { started: false, message: headlessLogin() };
    const cmd = resolve();
    const c = cmd && commandFor(cmd, ['auth', 'login', '--claudeai']);
    if (!c) return { started: false, message: `Claude Code CLI를 찾을 수 없습니다. 먼저 설치하세요: ${INSTALL_CMD}` };
    return guardedLaunch(
      'claude-login',
      {
        title: 'Claude Code 로그인',
        ...c,
        env: childEnv(),
        note: 'Claude 구독(claude.ai) 계정으로 로그인합니다. Console/API 로그인은 사용량 요금이 부과되니 고르지 마세요.',
      },
      '새 창에서 Claude Code 로그인(claude auth login --claudeai)을 시작했습니다. 열린 브라우저에서 claude.ai 구독 계정으로 로그인하세요 — Anthropic Console/API 옵션은 사용량 요금이 부과되니 고르지 마세요. "완료"가 보이면 창을 닫고 상태를 새로고침하세요.',
      'Claude 로그인 창이 이미 열려 있습니다. 그 창에서 진행하세요 (30초 뒤 다시 열 수 있습니다).',
    );
  },

  /**
   * 창 없는 로그인: `claude auth login --claudeai` 는 TTY 가 아니어도 localhost 콜백으로 끝까지 진행된다
   * (실측: 브라우저 리디렉션만으로 "Login successful." 후 0 종료). "Paste code here if prompted" 는
   * 콜백이 안 될 때의 예비 경로라 stdin 은 열어 두기만 하고 아무것도 쓰지 않는다.
   */
  runLogin(onUpdate, signal): Promise<SetupOutcome> {
    return exclusive('claude', 'Claude 로그인/설치가 이미 진행 중입니다.', async () => {
      if (isHeadlessServer()) return { ok: false, message: headlessLogin() };
      const cmd = resolve();
      const c = cmd && commandFor(cmd, ['auth', 'login', '--claudeai']);
      if (!c) return { ok: false, message: `Claude Code CLI가 설치되어 있지 않습니다. 먼저 설치하세요 (${INSTALL_CMD}).` };
      onUpdate({ message: '브라우저에 Claude 로그인 페이지를 여는 중…' });
      const r = await runHidden(
        { ...c, env: childEnv(), keepStdinOpen: true, urlHosts: ['claude.ai', 'claude.com', 'anthropic.com'] },
        (u) =>
          onUpdate(
            u.url
              ? { ...u, message: '열린 브라우저에서 claude.ai 구독 계정으로 로그인하세요 (Console/API 로그인은 요금 부과). 탭이 안 열렸으면 아래 링크를 여세요.' }
              : u,
          ),
        signal,
      );
      const common = commonFailure(r, 'Claude 로그인');
      if (common) return common;
      if (r.code === 0) {
        const s = await claudeSetup();
        return s.auth === 'ok'
          ? { ok: true, message: `Claude 로그인 완료 (${s.authDetail ?? '로그인됨'}).` }
          : { ok: false, message: 'Claude 로그인 과정은 끝났지만 로그인 상태가 확인되지 않습니다. 터미널 모드로 다시 시도하세요.' };
      }
      return { ok: false, message: `Claude 로그인 실패 (종료 코드 ${r.code}). 브라우저 인증이 끝나지 않았다면 터미널 모드로 시도하세요.` };
    });
  },

  /** 창 없는 설치: 공식 PowerShell 설치 스크립트 (~/.local/bin/claude.exe). */
  runInstall(onUpdate, signal): Promise<SetupOutcome> {
    return exclusive('claude', 'Claude 로그인/설치가 이미 진행 중입니다.', async () => {
      if (process.platform !== 'win32') return { ok: false, message: '자동 설치는 Windows에서만 지원합니다. 터미널에서 `curl -fsSL https://claude.ai/install.sh | bash` 를 실행하세요.' };
      onUpdate({ message: 'Claude Code 설치 중 (공식 설치 스크립트)…' });
      const r = await runHidden({ ...installSpec(), env: childEnv() }, onUpdate, signal);
      const common = commonFailure(r, 'Claude Code 설치');
      if (common) return common;
      if (r.code === 0 && resolve()) return { ok: true, message: 'Claude Code 설치 완료. 이제 로그인하세요.' };
      if (r.code === 0) return { ok: false, message: '설치 스크립트는 끝났지만 claude.exe 를 찾지 못했습니다. 서버를 재시작하거나 CLAUDE_CLI_PATH 를 지정하세요.' };
      return { ok: false, message: installFailureMessage(r.log, 'Claude Code 설치') };
    });
  },

  async startInstall(): Promise<SetupLaunchResult> {
    if (process.platform !== 'win32') {
      return { started: false, message: '자동 설치는 Windows에서만 지원합니다. 터미널에서 `curl -fsSL https://claude.ai/install.sh | bash` 를 실행하세요.' };
    }
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return guardedLaunch(
      'claude-install',
      { title: 'Claude Code 설치', file: ps, args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', INSTALL_PS] },
      '새 창에서 Claude Code 공식 설치 스크립트(irm https://claude.ai/install.ps1 | iex)를 실행했습니다. "완료"가 보이면 창을 닫고 로그인 버튼을 누르세요.',
      'Claude 설치 창이 이미 열려 있습니다.',
    );
  },

  async *send(req: AgentRequest): AsyncIterable<AgentChunk> {
    const cmd = resolve();
    if (!cmd) throw new Error(INSTALL_HINT);

    const system = buildSystemPrompt(req);
    // 시스템 프롬프트는 인자로 전달(셸 미경유 직접 실행일 때만). 너무 길거나 cmd.exe 경유면 stdin에 합친다.
    const sysAsArg = !cmd.viaCmd && system.length < 12_000;
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      // 개발 모드: 작업 폴더 안의 파일 수정은 자동 승인(acceptEdits), 명령 실행(Bash)은 미리 허용.
      //   그 밖의 권한 요청(폴더 밖 수정 등)은 물어볼 사람이 없으므로 거부된다.
      // 대화 모드: 읽기 전용 도구만.
      ...(req.dev
        ? ['--permission-mode', 'acceptEdits', '--tools', 'Read,Grep,Glob,Edit,Write,Bash', '--allowedTools', 'Bash']
        : ['--permission-mode', 'dontAsk', '--tools', 'Read,Grep,Glob']),
      '--strict-mcp-config',
      '--no-session-persistence',
      '--disable-slash-commands',
    ];
    if (sysAsArg) args.push('--system-prompt', system);
    if (req.model) args.push('--model', req.model);
    if (req.effort && EFFORTS.includes(req.effort)) args.push('--effort', req.effort);

    const limit = timeoutMs();
    const run = runCli({
      cmd,
      args,
      cwd: req.workdir,
      input: buildCliPrompt(req, { includeSystem: !sysAsArg }),
      signal: req.signal,
      timeoutMs: limit,
      env: childEnv(),
    });

    const filter = createReplyFilter(req);
    let streamed = false;
    let resultText = '';
    let isError = false;
    let gotResult = false;
    let assistantError = '';
    try {
      for await (const line of run.lines) {
        if (!line.startsWith('{')) continue;
        let ev: any;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev.type === 'stream_event' && !ev.parent_tool_use_id) {
          const e = ev.event;
          if (e?.type === 'content_block_delta' && e.delta?.type === 'text_delta' && typeof e.delta.text === 'string') {
            streamed = true;
            const out = filter.push(e.delta.text);
            if (out) yield { type: 'text', delta: out };
          }
        } else if (ev.type === 'assistant' && ev.error) {
          assistantError = String(ev.error);
        } else if (ev.type === 'result') {
          gotResult = true;
          isError = !!ev.is_error || (typeof ev.subtype === 'string' && ev.subtype !== 'success');
          resultText = typeof ev.result === 'string' ? ev.result : '';
          if (isError && !resultText) resultText = Array.isArray(ev.errors) ? ev.errors.join('\n') : String(ev.subtype ?? '');
        }
      }
    } finally {
      run.kill();
    }
    const res = await run.done;
    if (req.signal.aborted || res.aborted) return;
    if (res.spawnError) throw friendlyError('Claude', res.spawnError.message, HINTS);
    if (res.timedOut) throw friendlyError('Claude', res.stderrTail, HINTS, { timedOut: true, timeoutMs: limit });
    if (!gotResult || isError) {
      const detail = [resultText, assistantError, res.stderrTail, gotResult ? '' : res.stdoutTail, `exit ${res.code}`].filter(Boolean).join('\n');
      throw friendlyError('Claude', detail, HINTS);
    }
    if (!streamed && resultText) {
      const out = filter.push(resultText);
      if (out) yield { type: 'text', delta: out };
    }
    const rest = filter.flush();
    if (rest) yield { type: 'text', delta: rest };
  },
};
