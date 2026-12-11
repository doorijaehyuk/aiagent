/**
 * CLI 설치/로그인 창 띄우기 (워커 C 소유).
 *
 * 방식 (Windows): cmd.exe /d /c start "" "<node.exe>" "<setup-runner.cjs>" <base64-JSON>
 *  - `start` 는 콘솔 프로그램에 항상 새 콘솔 창을 만들어 주므로, 서버가 창 없이 떠 있어도 창이 보인다.
 *    (Node의 detached:true 로는 이 환경에서 콘솔 창이 생기지 않았다 — 실험으로 확인.)
 *    러너는 표준 핸들이 NUL 로 물려와도 CONIN$/CONOUT$ 를 직접 열어 창의 콘솔을 쓴다.
 *  - cmd 명령줄에 들어가는 동적 값은 node.exe 경로와 러너 경로뿐이며, 둘 다 cmd 특수문자가 없는지 검사한다.
 *    실행할 명령(file/args)은 base64(JSON)로 감싸 cmd가 해석할 문자가 없다. 요청에서 오는 값은 없다.
 *  - 러너는 셸 없이 대상 명령을 실행하고, 성공이면 "완료 — 이 창을 닫아도 됩니다.", 실패면 오류를 남긴 채 대기.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentSetup, SetupLaunchResult } from '../../../shared/protocol';
import type { Availability } from './types';
import { isHeadlessServer, type ResolvedCommand } from './cli-process';

const IS_WIN = process.platform === 'win32';
const RUNNER_PATH = fileURLToPath(new URL('./setup-runner.cjs', import.meta.url));

export interface LaunchSpec {
  title: string;
  file: string;
  args: string[];
  /** 창 위쪽에 보여 줄 안내 한 줄 (선택) */
  note?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/** cmd.exe 명령줄에 따옴표로 넣어도 안전한 경로인지 */
const CMD_SAFE_PATH = /^[^"%!^&|<>\r\n]+$/;

export function displayCommand(file: string, args: string[]): string {
  return [file, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
}

/** 실제로 spawn 할 [file, args, verbatim] (표시/테스트용) */
export function launchArgv(spec: LaunchSpec): { file: string; args: string[] } {
  const payload = Buffer.from(
    JSON.stringify({ title: spec.title, file: spec.file, args: spec.args, note: spec.note, display: displayCommand(spec.file, spec.args) }),
    'utf8',
  ).toString('base64');
  for (const p of [process.execPath, RUNNER_PATH]) {
    if (!CMD_SAFE_PATH.test(p)) throw new Error(`경로에 cmd 특수문자가 있어 창을 띄울 수 없습니다: ${p}`);
  }
  const line = `start "" "${process.execPath}" "${RUNNER_PATH}" ${payload}`;
  return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`] };
}

/** 테스트 전용: 실제 창을 띄우는 대신 spec 을 가로챈다. */
let interceptor: ((spec: LaunchSpec) => void) | null = null;
export function _interceptLaunches(fn: ((spec: LaunchSpec) => void) | null) {
  interceptor = fn;
}

/**
 * 로그인/설치 창에는 어떤 API 키도 물려주지 않는다 (로그인이 키 방식으로 새지 않게).
 * GEMINI_/GOOGLE_ 키는 Antigravity CLI 가 읽을 수 있으므로 gemini-api 에이전트가 없어도 계속 지운다.
 */
const ALL_METERED_KEYS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY',
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'META_MODEL_API_KEY', 'MODEL_API_KEY',
];

export function launchWindow(rawSpec: LaunchSpec): { ok: boolean; error?: string } {
  const env = { ...(rawSpec.env ?? process.env) };
  for (const k of ALL_METERED_KEYS) delete env[k];
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const spec = { ...rawSpec, env };
  if (interceptor) {
    interceptor(spec);
    return { ok: true };
  }
  if (!IS_WIN) {
    return {
      ok: false,
      error: `이 서버에서는 새 터미널 창을 열 수 없습니다 (Windows 전용 기능). 서버에 SSH 로 접속해 직접 실행하세요: ${displayCommand(spec.file, spec.args)}`,
    };
  }
  if (!existsSync(RUNNER_PATH)) return { ok: false, error: `러너 파일이 없습니다: ${RUNNER_PATH}` };
  try {
    const { file, args } = launchArgv(spec);
    const child = spawn(file, args, {
      cwd: spec.cwd ?? os.homedir(),
      env: spec.env ?? process.env,
      windowsVerbatimArguments: true,
      // windowsHide:true 로 두면 start 가 만든 새 콘솔까지 숨겨진다(SW_HIDE 상속, 실험으로 확인).
      windowsHide: false,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
    return { ok: child.pid !== undefined };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/* -------- 중복 실행 방지 -------- */
const recent = new Map<string, number>();
const GUARD_MS = 30_000;

export function guardedLaunch(key: string, spec: LaunchSpec, okMessage: string, busyMessage: string): SetupLaunchResult {
  const last = recent.get(key);
  if (last && Date.now() - last < GUARD_MS) return { started: false, message: busyMessage };
  const r = launchWindow(spec);
  if (!r.ok) return { started: false, message: `창을 열지 못했습니다: ${r.error ?? '알 수 없는 오류'}` };
  recent.set(key, Date.now());
  return { started: true, message: okMessage };
}

/** checkSetup 결과와 일치하는 checkAvailability 값 */
export function availabilityFromSetup(s: AgentSetup, name: string): Availability {
  if (!s.installed) {
    return s.canInstall
      ? { available: false, reason: `${name} CLI 설치 필요 — 설치 버튼을 누르세요. (직접 설치: ${s.installCommand ?? '-'})` }
      : { available: false, reason: `${name} CLI 설치 필요 — 서버 터미널(SSH)에서 직접 설치하세요: ${s.installCommand ?? '-'}` };
  }
  if (s.auth === 'needed') {
    const how = s.canLogin ? '로그인 버튼을 누르세요.' : `서버에 SSH 로 접속해 \`${s.loginCommand ?? '-'}\` 를 실행하세요.`;
    return { available: false, reason: `${name} 로그인 필요 — ${how}${s.authDetail ? ` (${s.authDetail})` : ''}` };
  }
  return { available: true };
}

/* -------- 명령 구성 도우미 -------- */

/** ResolvedCommand + 인자 → 러너가 실행할 file/args. .cmd 를 해석하지 못한 경우 null. */
export function commandFor(cmd: ResolvedCommand, args: string[]): { file: string; args: string[] } | null {
  if (cmd.viaCmd) return null;
  return { file: cmd.file, args: [...cmd.prefixArgs, ...args] };
}

/**
 * `npm i -g <pkg>` 를 셸 없이: node 와 함께 설치된 npm-cli.js 로 실행.
 *  - Windows: <node 폴더>/node_modules/npm
 *  - POSIX:   <prefix>/lib/node_modules/npm (node = <prefix>/bin/node; NodeSource 는 /usr, nvm/tarball 은 그 폴더)
 * POSIX 에서 전역 prefix 가 /usr 처럼 쓰기 불가면 EACCES 로 실패한다 → deploy/install-ubuntu.sh 가 ~/.npm-global 로 설정.
 */
export function npmGlobalInstall(pkg: string): { file: string; args: string[] } | null {
  const binDir = path.dirname(process.execPath);
  const candidates = IS_WIN
    ? [path.join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')]
    : [path.join(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), '/usr/lib/node_modules/npm/bin/npm-cli.js', '/usr/local/lib/node_modules/npm/bin/npm-cli.js'];
  const npmCli = candidates.map((c) => path.resolve(c)).find((c) => existsSync(c));
  if (!npmCli) return null;
  return { file: process.execPath, args: [npmCli, 'install', '-g', pkg] };
}

export { isHeadlessServer };

/** 헤드리스 서버에서 로그인 버튼을 눌렀을 때의 즉시 실패 안내 */
export function headlessLoginMessage(name: string, sshCommand: string, extra?: string): string {
  return (
    `이 서버에는 화면(브라우저)이 없어 대시보드에서 ${name} 로그인을 진행할 수 없습니다. ` +
    `내 PC에서 서버에 SSH 로 접속해 다음 명령을 실행하세요: ${sshCommand}` +
    (extra ? ` — ${extra}` : '') +
    ' 로그인 후 대시보드에서 상태를 새로고침하세요.'
  );
}
