/**
 * Antigravity CLI(agy) 어댑터 (kind 'cli', provider 'google').
 *
 * Gemini CLI가 개인 계정용 지원을 종료하고 Antigravity CLI로 이전된 뒤의 대체재.
 * 호출: agy --input-format stream-json --output-format stream-json --mode plan
 *        --disable-slash-commands   (프롬프트 1줄은 stdin NDJSON으로 전달)
 *   - stdin: {"event":"user","message":{"content":"<대화 전체 프롬프트>"}} 1줄.
 *     stdin을 닫으면 그 턴이 끝나고 result 이벤트 뒤 프로세스가 종료된다.
 *   - stdout NDJSON: init 1회 → step_update(text_delta) → result(status/response) 1회.
 *   - --mode plan: 파일 수정·명령 실행 같은 작업을 하지 않고 대화로만 기여한다.
 *     (방 규칙도 "작업은 하지 말고 대화로만 기여"이므로 plan 모드가 맞다.)
 *   - 사용자 텍스트는 명령줄이 아니라 stdin(JSON)으로만 전달한다.
 *     (argv에는 고정 플래그와 --model 값만 들어간다.)
 */
import type { AgentAdapter, AgentChunk, AgentRequest, Availability, SetupOutcome } from './types';
import { commonFailure, exclusive, installFailureMessage, runHidden } from './setup-hidden';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCliPrompt, createReplyFilter } from './prompt';
import { cliEnv, friendlyError, home, resolveCommand, runCli, timeoutMs } from './cli-process';
import type { AgentSetup, SetupLaunchResult } from '../../../shared/protocol';
import { availabilityFromSetup, commandFor, guardedLaunch } from './setup';

const HINTS = {
  auth: 'Antigravity 로그인이 필요합니다. 터미널에서 `agy acp --login`을 실행해 Google 계정으로 로그인한 뒤 다시 시도하세요.',
  quota: 'Antigravity 사용량 한도에 도달했습니다. 잠시 후 다시 시도하세요.',
  model: 'Antigravity에서 이 모델을 사용할 수 없습니다. 에이전트 설정의 모델을 바꾸거나 비워 두세요.',
};

/** agy OAuth 토큰 파일 (로그인 시 ~/.gemini/antigravity-cli/ 아래에 저장됨). 내용물은 읽지 않는다. */
function tokenPath(): string {
  const dir = process.env.GEMINI_CLI_HOME || os.homedir();
  return path.join(dir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
}

function resolve() {
  return resolveCommand('agy', {
    envVar: 'AGY_CLI_PATH',
    extraCandidates: [path.join(home, '.local', 'bin', 'agy')],
  });
}

const INSTALL_CMD = 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
const LOGIN_CMD = 'agy acp --login';

async function antigravitySetup(): Promise<AgentSetup> {
  const cmd = resolve();
  const base = { canLogin: true, canInstall: true, loginCommand: LOGIN_CMD, installCommand: INSTALL_CMD };
  if (!cmd) return { installed: false, auth: 'unknown', ...base };
  const hasToken = existsSync(tokenPath());
  return hasToken
    ? { installed: true, auth: 'ok', authDetail: 'Google 계정 로그인', ...base }
    : { installed: true, auth: 'needed', authDetail: 'Google 로그인 정보 없음', ...base };
}

export const antigravityAdapter: AgentAdapter = {
  id: 'antigravity',
  name: 'Antigravity',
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
      if (existsSync(tokenPath())) return { ok: true, message: 'Antigravity 로그인 완료 (Google 계정).' };
      return {
        ok: false,
        message:
          '대시보드에서는 Antigravity 인증 코드를 입력할 방법이 없어 로그인을 마칠 수 없습니다. ' +
          '터미널에서 `agy acp --login`을 실행해 브라우저에서 로그인한 뒤 나온 코드를 붙여넣으세요.',
      };
    });
  },

  runInstall(onUpdate, signal): Promise<SetupOutcome> {
    return exclusive('antigravity', 'Antigravity 로그인/설치가 이미 진행 중입니다.', async () => {
      const scriptPath = path.join(os.tmpdir(), 'aiagent-agy-install.sh');
      onUpdate({ message: 'Antigravity 공식 설치 스크립트를 받는 중…' });
      const dl = await runHidden(
        { file: 'curl', args: ['-fsSL', 'https://antigravity.google/cli/install.sh', '-o', scriptPath], cwd: os.tmpdir() },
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

  async startInstall(): Promise<SetupLaunchResult> {
    return guardedLaunch(
      'antigravity-install',
      {
        title: 'Antigravity 설치',
        file: 'curl',
        args: ['-fsSL', 'https://antigravity.google/cli/install.sh', '-o', path.join(os.tmpdir(), 'aiagent-agy-install.sh')],
      },
      '새 창에서 Antigravity CLI 설치를 시작했습니다.',
      'Antigravity 설치 창이 이미 열려 있습니다.',
    );
  },

  async *send(req: AgentRequest): AsyncIterable<AgentChunk> {
    const cmd = resolve();
    if (!cmd) throw new Error(`Antigravity CLI(agy)를 찾을 수 없습니다. \`${INSTALL_CMD}\`로 설치하세요.`);

    const prompt = buildCliPrompt(req, { includeSystem: true });
    const input = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
    const args = [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--mode',
      'plan',
      '--disable-slash-commands',
    ];
    if (req.model) args.push('--model', req.model);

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
      throw friendlyError('Antigravity', [errorText, res.stderrTail, res.code != null ? `exit ${res.code}` : ''].filter(Boolean).join('\n'), HINTS, {
        timedOut: res.timedOut,
        timeoutMs: timeoutMs(),
      });
    }
    const rest = filter.flush();
    if (rest) yield { type: 'text', delta: rest };
  },
};
