/**
 * CLI 어댑터 공통: 실행 파일 탐색, Windows .cmd 셔임 해석, 스트리밍 실행, 프로세스 트리 종료, 오류 메시지.
 *
 * Windows 주의점:
 *  - Node는 CVE-2024-27980 이후 .cmd/.bat을 shell 없이 spawn하지 못한다(EINVAL).
 *    npm 셔임(.cmd)을 파싱해 실제 대상(node 스크립트 또는 .exe)을 직접 실행한다.
 *  - 사용자 텍스트는 절대 명령줄 문자열에 이어붙이지 않는다. 프롬프트는 stdin(UTF-8)으로 전달.
 *  - 중단 시 taskkill /T /F 로 프로세스 트리 전체를 종료한다.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';

const IS_WIN = process.platform === 'win32';

export interface ResolvedCommand {
  /** 실제로 spawn할 실행 파일 */
  file: string;
  /** 사용자 인자 앞에 붙일 인자 (예: node 스크립트 경로) */
  prefixArgs: string[];
  /** 사람이 읽을 원래 경로 */
  source: string;
  /** 셔임 해석 실패 시 cmd.exe 경유 실행 (인자는 안전 문자만 허용) */
  viaCmd?: boolean;
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** npm이 만든 .cmd 셔임에서 실제 대상(js 또는 exe)을 뽑아낸다. */
function parseCmdShim(cmdPath: string): ResolvedCommand | null {
  let text: string;
  try {
    text = readFileSync(cmdPath, 'utf8');
  } catch {
    return null;
  }
  const dir = path.dirname(cmdPath);
  // 예: "%_prog%" --no-warnings=DEP0040 "%dp0%\node_modules\@google\gemini-cli\dist\index.js" %*
  const m = text.match(/"%_prog%"\s+((?:[^"\r\n]*?\s+)?)"%dp0%\\([^"\r\n]+)"\s+%\*/);
  if (m) {
    const target = path.join(dir, m[2]);
    if (!isFile(target)) return null;
    const nodeFlags = m[1].trim() ? m[1].trim().split(/\s+/) : [];
    const localNode = path.join(dir, 'node.exe');
    const nodeExe = isFile(localNode) ? localNode : process.execPath;
    return { file: nodeExe, prefixArgs: [...nodeFlags, target], source: cmdPath };
  }
  // 예: "%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*
  const m2 = text.match(/"%dp0%\\([^"\r\n]+\.exe)"\s+%\*/i);
  if (m2) {
    const target = path.join(dir, m2[1]);
    if (isFile(target)) return { file: target, prefixArgs: [], source: cmdPath };
  }
  return null;
}

/** POSIX: 실행 권한이 있는지 */
function isExecutable(p: string): boolean {
  try {
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveFile(p: string): ResolvedCommand | null {
  if (!isFile(p)) return null;
  if (!IS_WIN) {
    // npm 전역 설치는 bin/<name> → ../lib/node_modules/<pkg>/…/cli.js 심볼릭 링크 (#!/usr/bin/env node).
    // systemd 처럼 PATH 에 node 가 없을 수 있으므로 실제 대상이 JS 면 현재 node 로 직접 실행한다.
    let real = p;
    try {
      real = realpathSync(p);
    } catch {
      /* 그대로 */
    }
    const rext = path.extname(real).toLowerCase();
    if (rext === '.js' || rext === '.mjs' || rext === '.cjs') return { file: process.execPath, prefixArgs: [real], source: p };
    return isExecutable(p) ? { file: p, prefixArgs: [], source: p } : null;
  }
  const ext = path.extname(p).toLowerCase();
  if (IS_WIN && (ext === '.cmd' || ext === '.bat')) {
    return parseCmdShim(p) ?? { file: p, prefixArgs: [], source: p, viaCmd: true };
  }
  if (IS_WIN && ext === '.ps1') {
    const cmd = p.slice(0, -4) + '.cmd';
    return isFile(cmd) ? resolveFile(cmd) : null;
  }
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return { file: process.execPath, prefixArgs: [p], source: p };
  }
  if (IS_WIN && ext !== '.exe' && ext !== '.com') {
    // 확장자 없는 파일(sh 셔임 등)은 Windows에서 직접 실행 불가 → 형제 .cmd/.exe 시도
    for (const e of ['.exe', '.cmd']) {
      const r = isFile(p + e) ? resolveFile(p + e) : null;
      if (r) return r;
    }
    return null;
  }
  return { file: p, prefixArgs: [], source: p };
}

/**
 * 실행 파일 탐색: env 오버라이드 → PATH → 추가 후보 경로.
 */
export function resolveCommand(name: string, opts: { envVar?: string; extraCandidates?: string[] } = {}): ResolvedCommand | null {
  const override = opts.envVar ? process.env[opts.envVar]?.trim().replace(/^"(.*)"$/, '$1') : undefined;
  if (override) return resolveFile(override);

  const exts = IS_WIN ? ['.exe', '.cmd', '.bat'] : [''];
  const dirs = (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const r = resolveFile(path.join(dir.replace(/^"(.*)"$/, '$1'), name + ext));
      if (r) return r;
    }
  }
  for (const c of opts.extraCandidates ?? []) {
    const r = resolveFile(c);
    if (r) return r;
  }
  if (!IS_WIN) {
    for (const dir of posixBinDirs()) {
      const r = resolveFile(path.join(dir, name));
      if (r) return r;
    }
  }
  return null;
}

export const home = os.homedir();

/**
 * 브라우저를 띄울 수 없는 서버(헤드리스 Linux: DISPLAY/WAYLAND_DISPLAY 없음, systemd 서비스 포함)인지.
 * 이 경우 대시보드의 로그인 버튼은 동작한 척하지 않고, SSH 에서 실행할 명령을 안내한다.
 */
export function isHeadlessServer(): boolean {
  return process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
}

/**
 * POSIX 에서 PATH 밖에 흔히 있는 CLI 설치 위치. systemd 서비스는 PATH 가 최소라 이 후보가 중요하다.
 *  - ~/.local/bin (Claude 공식 설치 스크립트, pipx 등), ~/.npm-global/bin (사용자 npm prefix)
 *  - 현재 node 옆 bin (nvm/공식 tarball 의 npm 전역 bin), $NPM_CONFIG_PREFIX/bin
 *  - ~/.nvm/versions/node/<최신>/bin, ~/.volta/bin, /usr/local/bin, /usr/bin, /opt/homebrew/bin
 */
export function posixBinDirs(): string[] {
  const dirs = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.dirname(process.execPath),
  ];
  const prefix = process.env.NPM_CONFIG_PREFIX || process.env.npm_config_prefix;
  if (prefix) dirs.push(path.join(prefix, 'bin'));
  try {
    const nvm = path.join(process.env.NVM_DIR || path.join(home, '.nvm'), 'versions', 'node');
    const versions = readdirSync(nvm)
      .filter((v) => /^v\d+/.test(v))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of versions) dirs.push(path.join(nvm, v, 'bin'));
  } catch {
    /* nvm 없음 */
  }
  dirs.push(path.join(home, '.volta', 'bin'), '/usr/local/bin', '/usr/bin', '/opt/homebrew/bin');
  return [...new Set(dirs)];
}

/** 유료(종량제) API 에이전트 사용 여부. 기본 꺼짐. */
export function paidApiEnabled(): boolean {
  return process.env.ENABLE_PAID_API_AGENTS === '1';
}

/**
 * CLI 자식 프로세스용 env. 유료 플래그가 꺼져 있으면 종량제 과금으로 이어질 수 있는
 * API 키 변수들을 제거해 CLI가 자체 로그인(구독)만 쓰게 한다.
 */
export function cliEnv(meteredKeys: string[], alwaysStrip: string[] = []): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of alwaysStrip) delete env[k];
  if (!paidApiEnabled()) for (const k of meteredKeys) delete env[k];
  return env;
}

/* ---------------- 실행 ---------------- */

export interface RunOptions {
  cmd: ResolvedCommand;
  args: string[];
  cwd: string;
  /** stdin으로 보낼 텍스트 (UTF-8). undefined면 stdin을 바로 닫는다. */
  input?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface RunResult {
  code: number | null;
  stderrTail: string;
  stdoutTail: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: Error;
}

export interface CliRun {
  /** stdout 줄 단위 (UTF-8) */
  lines: AsyncIterable<string>;
  done: Promise<RunResult>;
  kill(): void;
}

const SAFE_ARG = /^[\w.\-=:,/\\@+]*$/;

function quoteForCmd(a: string): string {
  if (!SAFE_ARG.test(a)) throw new Error(`안전하지 않은 인자라 cmd.exe로 전달할 수 없습니다: ${a.slice(0, 40)}`);
  return a === '' ? '""' : a;
}

export function killTree(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (IS_WIN) {
    try {
      const k = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      k.on('error', () => child.kill());
    } catch {
      child.kill();
    }
  } else {
    // POSIX: spawn 시 detached:true 로 새 프로세스 그룹(pgid = pid)을 만들었다.
    // 그룹 전체에 SIGTERM → 3초 뒤에도 남아 있으면 SIGKILL.
    const pgid = child.pid;
    try {
      process.kill(-pgid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
    const t = setTimeout(() => {
      try {
        process.kill(-pgid, 0); // 그룹이 남아 있는지 (없으면 ESRCH)
        process.kill(-pgid, 'SIGKILL');
      } catch {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    }, KILL_GRACE_MS);
    t.unref();
  }
}

const KILL_GRACE_MS = 3000;

function tail(s: string, n = 1500) {
  return s.length > n ? s.slice(-n) : s;
}

export function runCli(o: RunOptions): CliRun {
  let file = o.cmd.file;
  let args = [...o.cmd.prefixArgs, ...o.args];
  let verbatim = false;
  if (o.cmd.viaCmd) {
    const line = [`"${o.cmd.file}"`, ...args.map(quoteForCmd)].join(' ');
    file = process.env.ComSpec || 'cmd.exe';
    args = ['/d', '/s', '/c', `"${line}"`];
    verbatim = true;
  }

  const child = spawn(file, args, {
    cwd: o.cwd,
    env: { NO_COLOR: '1', FORCE_COLOR: '0', TERM: 'dumb', ...(o.env ?? process.env) },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: verbatim,
    detached: !IS_WIN, // POSIX: 프로세스 그룹 단위로 종료하기 위해
  });

  let stderr = '';
  let stdoutTail = '';
  let timedOut = false;
  let aborted = false;
  let spawnError: Error | undefined;

  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (d: string) => {
    stderr = tail(stderr + d, 8000);
  });
  child.stdin!.on('error', () => {}); // 프로세스가 먼저 죽으면 EPIPE
  if (o.input !== undefined) child.stdin!.end(Buffer.from(o.input, 'utf8'));
  else child.stdin!.end();

  const onAbort = () => {
    aborted = true;
    killTree(child);
  };
  if (o.signal) {
    if (o.signal.aborted) onAbort();
    else o.signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = o.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, o.timeoutMs)
    : undefined;

  const done = new Promise<RunResult>((resolve) => {
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stderrTail: tail(stripAnsi(stderr)), stdoutTail: tail(stripAnsi(stdoutTail)), timedOut, aborted, spawnError });
    };
    child.on('error', (e) => {
      spawnError = e;
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });

  const rl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
  const lines = (async function* () {
    try {
      for await (const line of rl) {
        stdoutTail = tail(stdoutTail + line + '\n', 4000);
        yield line;
      }
    } finally {
      rl.close();
    }
  })();

  return { lines, done, kill: () => killTree(child) };
}

/** --version 같은 짧은 명령을 실행 (가용성 검사용). throw 하지 않는다. */
export async function quickRun(
  cmd: ResolvedCommand,
  args: string[],
  timeoutMs = 8000,
  env?: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; out: string; stdout: string; code: number | null; timedOut: boolean }> {
  try {
    const run = runCli({ cmd, args, cwd: os.tmpdir(), timeoutMs, env });
    let out = '';
    for await (const l of run.lines) out += l + '\n';
    const r = await run.done;
    if (r.timedOut) return { ok: false, out: '시간 초과', stdout: out, code: null, timedOut: true };
    if (r.spawnError) return { ok: false, out: r.spawnError.message, stdout: '', code: null, timedOut: false };
    return { ok: r.code === 0, out: [out, r.stderrTail].filter(Boolean).join('\n').trim(), stdout: out, code: r.code, timedOut: false };
  } catch (e) {
    return { ok: false, out: e instanceof Error ? e.message : String(e), stdout: '', code: null, timedOut: false };
  }
}

/**
 * node 스크립트로 해석된 CLI의 버전을 package.json에서 읽는다 (spawn 없음).
 * gemini-cli처럼 기동만 15~20초 걸리는 CLI의 가용성 검사용.
 */
export function packageVersion(cmd: ResolvedCommand): string | null {
  const script = cmd.prefixArgs.find((a) => /\.(c|m)?js$/i.test(a));
  if (!script || !isFile(script)) return null;
  let dir = path.dirname(script);
  for (let i = 0; i < 5; i++) {
    const pj = path.join(dir, 'package.json');
    if (existsSync(pj)) {
      try {
        const v = JSON.parse(readFileSync(pj, 'utf8'))?.version;
        if (typeof v === 'string') return v;
      } catch {
        /* 계속 */
      }
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/* ---------------- 오류 메시지 ---------------- */

export function stripAnsi(s: string) {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
}

export type ErrorKind = 'auth' | 'quota' | 'model' | 'network' | 'other';

export function classifyError(text: string): ErrorKind {
  const t = text.toLowerCase();
  if (/model_not_found|model .*(not (found|supported|available)|does not exist)|unknown model|invalid model|not_found_error.*model|is not supported when using/.test(t)) return 'model';
  if (/not logged in|please run \/login|login required|log in|unauthori[sz]ed|\b401\b|invalid api key|invalid_api_key|authentication|auth method|credentials|oauth|token (has )?expired|re-?authenticate/.test(t)) return 'auth';
  if (/\b429\b|quota|rate[ _-]?limit|usage limit|resource_exhausted|too many requests|credit balance|billing|insufficient/.test(t)) return 'quota';
  if (/enotfound|econnrefused|econnreset|etimedout|network|fetch failed|socket hang up|getaddrinfo/.test(t)) return 'network';
  return 'other';
}

export function timeoutMs(): number {
  const v = Number(process.env.AGENT_CLI_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 5 * 60_000;
}

/** 사용자에게 보일 짧은 한국어 오류 + 원문 꼬리 */
export function friendlyError(
  agent: string,
  detail: string,
  hints: Partial<Record<ErrorKind, string>>,
  extra?: { timedOut?: boolean; timeoutMs?: number },
): Error {
  const raw = stripAnsi(detail).trim();
  let head: string;
  if (extra?.timedOut) {
    head = `${agent} 응답 시간이 초과되었습니다(${Math.round((extra.timeoutMs ?? 0) / 1000)}초). 다시 시도하거나 AGENT_CLI_TIMEOUT_MS를 늘리세요.`;
  } else {
    const kind = classifyError(raw);
    const defaults: Record<ErrorKind, string> = {
      auth: `${agent} 로그인/인증이 필요합니다.`,
      quota: `${agent} 사용량 한도 또는 요금 한도에 도달했습니다. 잠시 후 다시 시도하거나 요금제를 확인하세요.`,
      model: `${agent}에서 지정한 모델을 사용할 수 없습니다. 에이전트 설정에서 모델을 바꾸거나 비워 두세요.`,
      network: `${agent} 서버에 연결하지 못했습니다. 네트워크 상태를 확인하세요.`,
      other: `${agent} 실행 중 오류가 발생했습니다.`,
    };
    head = hints[kind] ?? defaults[kind];
  }
  const t = raw.length > 600 ? '…' + raw.slice(-600) : raw;
  return new Error(t ? `${head}\n\n[원문] ${t}` : head);
}
