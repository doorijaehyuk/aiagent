/**
 * 창 없는(숨김) 로그인/설치 실행 (워커 C 소유). runLogin / runInstall 의 공통 부분.
 *
 *  - 대상 CLI를 windowsHide 로 실행하고 stdout/stderr 를 읽어 진행 상황(onUpdate)으로 넘긴다.
 *  - 출력에서 공급자 로그인 주소(https, 허용된 호스트만)를 찾아 onUpdate({url}) 로 알린다.
 *  - 로그 조각은 ANSI 제거 + 토큰처럼 보이는 값 가림 처리 후 전달.
 *  - CLI가 "브라우저를 열 수 없다"고 하면 캡처한 주소를 직접 연다
 *    (rundll32 url.dll,FileProtocolHandler <url> — 셸 없이 argv 로, https + 허용 호스트만).
 *  - 10분 하드 타임아웃, abort 시 프로세스 트리 종료, 에이전트당 동시에 1개만. 절대 throw 하지 않는다.
 */
import { spawn } from 'node:child_process';
import type { SetupOutcome, SetupUpdate } from './types';
import { isHeadlessServer, killTree, stripAnsi } from './cli-process';

export const SETUP_TIMEOUT_MS = 10 * 60_000;

export interface HiddenRunSpec {
  file: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** stdin 에 쓸 고정 텍스트 (예: 동의 프롬프트에 "y\n") */
  stdinText?: string;
  /** true 면 stdin 을 끝까지 열어 둔다 (EOF 로 CLI가 중단되는 경우 대비) */
  keepStdinOpen?: boolean;
  /** onUpdate({url}) 로 넘길 수 있는 로그인 페이지 호스트 */
  urlHosts?: string[];
  timeoutMs?: number;
}

export interface HiddenRunResult {
  code: number | null;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string;
  /** 전체 출력(가림 처리됨, 끝부분 최대 8000자) */
  log: string;
  url?: string;
}

/** 토큰/키로 보이는 값 가리기 */
export function redact(s: string): string {
  return s
    .replace(/([?&#](?:code|state|code_challenge|nonce|token|access_token|refresh_token|id_token|key|api_key)=)[^&\s"']+/gi, '$1***')
    .replace(/\b(sk|rk|pk)-[A-Za-z0-9_-]{8,}/g, '$1-***')
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '***')
    .replace(/\bya29\.[A-Za-z0-9_-]+/g, '***')
    .replace(/\b1\/\/[A-Za-z0-9_-]{20,}/g, '***')
    .replace(/(?<![\w/.-])[A-Za-z0-9_-]{40,}(?![\w/.-])/g, '***');
}

export function allowedUrl(raw: string, hosts: string[]): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return null;
    const h = u.hostname.toLowerCase();
    return hosts.some((x) => h === x || h.endsWith('.' + x)) ? u.toString() : null;
  } catch {
    return null;
  }
}

/** 캡처한 주소를 기본 브라우저로 연다 (셸 없음). */
export function openInBrowser(url: string, hosts: string[]): boolean {
  const ok = allowedUrl(url, hosts);
  if (!ok) return false;
  // 헤드리스 Linux(화면 없음)에는 열 브라우저가 없다 — 연 척하지 않는다
  if (isHeadlessServer()) return false;
  try {
    if (process.platform === 'win32') {
      const c = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', ok], { windowsHide: true, stdio: 'ignore', detached: true });
      c.on('error', () => {});
      c.unref();
    } else {
      const c = spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [ok], { stdio: 'ignore', detached: true });
      c.on('error', () => {});
      c.unref();
    }
    return true;
  } catch {
    return false;
  }
}

const BROWSER_FAIL = /(fail(ed)?|unable|could ?n[o']t|cannot)[^\n]{0,40}(open|launch)[^\n]{0,20}browser/i;

export function runHidden(spec: HiddenRunSpec, onUpdate: (u: SetupUpdate) => void, signal: AbortSignal): Promise<HiddenRunResult> {
  return new Promise((resolve) => {
    let log = '';
    let scan = '';
    let url: string | undefined;
    let timedOut = false;
    let aborted = false;
    let openedSelf = false;
    let settled = false;
    const hosts = spec.urlHosts ?? [];
    const safeUpdate = (u: SetupUpdate) => {
      try {
        onUpdate(u);
      } catch {
        /* 콜백 오류는 무시 */
      }
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spec.file, spec.args, {
        cwd: spec.cwd,
        env: { NO_COLOR: '1', FORCE_COLOR: '0', ...(spec.env ?? process.env) },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      resolve({ code: null, timedOut: false, aborted: false, spawnError: e instanceof Error ? e.message : String(e), log: '' });
      return;
    }

    const finish = (code: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve({ code, timedOut, aborted, spawnError, log, url });
    };

    const onData = (chunk: string) => {
      const plain = stripAnsi(chunk).replace(/\r(?!\n)/g, '\n');
      scan = (scan + plain).slice(-6000);
      if (!url && hosts.length) {
        for (const m of scan.matchAll(/https:\/\/[^\s"'<>]+/g)) {
          const ok = allowedUrl(m[0], hosts);
          if (ok) {
            url = ok;
            safeUpdate({ url });
            break;
          }
        }
      }
      if (url && !openedSelf && BROWSER_FAIL.test(scan)) {
        openedSelf = true;
        if (openInBrowser(url, hosts)) safeUpdate({ log: '\n[브라우저를 대신 열었습니다]\n' });
      }
      const r = redact(plain);
      log = (log + r).slice(-8000);
      safeUpdate({ log: r });
    };

    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.stdin!.on('error', () => {});
    if (spec.stdinText) child.stdin!.write(spec.stdinText);
    if (!spec.keepStdinOpen) child.stdin!.end();

    const onAbort = () => {
      aborted = true;
      killTree(child);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, spec.timeoutMs ?? SETUP_TIMEOUT_MS);

    child.on('error', (e) => finish(null, e.message));
    child.on('close', (code) => {
      try {
        child.stdin?.end();
      } catch {
        /* 무시 */
      }
      finish(code);
    });
  });
}

/* -------- 에이전트당 1개 -------- */
const running = new Set<string>();

export async function exclusive(key: string, busyMessage: string, fn: () => Promise<SetupOutcome>): Promise<SetupOutcome> {
  if (running.has(key)) return { ok: false, message: busyMessage };
  running.add(key);
  try {
    return await fn();
  } catch (e) {
    return { ok: false, message: `예상치 못한 오류: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    running.delete(key);
  }
}

/** 공통 실패 메시지 (취소/시간 초과/실행 실패). null 이면 호출 측이 판단. */
export function commonFailure(r: HiddenRunResult, what: string): SetupOutcome | null {
  if (r.aborted) return { ok: false, message: `${what}: 취소되었습니다.` };
  if (r.timedOut) return { ok: false, message: `${what}: 10분 안에 끝나지 않아 중단했습니다. 다시 시도하세요.` };
  if (r.spawnError) return { ok: false, message: `${what}: 시작하지 못했습니다 (${r.spawnError}).` };
  return null;
}

/** 설치 실패 원인 분류 (한국어) */
export function installFailureMessage(log: string, what: string): string {
  const t = log.toLowerCase();
  if (/enotfound|etimedout|econnreset|econnrefused|eai_again|network|getaddrinfo|unable to connect|could not resolve/.test(t)) {
    return `${what} 실패: 네트워크 연결 문제로 패키지를 받지 못했습니다. 인터넷/프록시 설정을 확인하고 다시 시도하세요.`;
  }
  if (/eacces|eperm|access is denied|액세스가 거부|permission denied|operation not permitted|ebusy/.test(t)) {
    if (process.platform !== 'win32') {
      return `${what} 실패: 권한 문제입니다 (npm 전역 폴더에 쓸 수 없음). 서버 터미널에서 \`npm config set prefix ~/.npm-global\` 로 사용자 폴더를 전역 위치로 지정한 뒤 다시 시도하세요 (deploy/install-ubuntu.sh 가 이 설정을 해 둡니다).`;
    }
    return `${what} 실패: 권한 문제입니다. 해당 CLI가 실행 중이면 모두 종료한 뒤 다시 시도하고, 계속되면 관리자 권한 터미널에서 직접 설치하세요.`;
  }
  if (/execution ?policy|running scripts is disabled|스크립트를 실행할 수 없|unauthorizedaccess|psSecurityexception/i.test(log)) {
    return `${what} 실패: PowerShell 실행 정책 때문에 설치 스크립트가 차단되었습니다. 관리자 PowerShell에서 정책을 확인하거나 터미널 모드로 설치하세요.`;
  }
  return `${what} 실패. 아래 로그를 확인하세요.`;
}
