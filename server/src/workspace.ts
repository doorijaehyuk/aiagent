/**
 * 방의 작업 폴더. 에이전트(CLI)는 이 폴더 안에서 파일을 만들고 고치고 명령을 실행한다.
 *  - 기본: <workdirs>/<roomId> (독립된 빈 git 저장소로 만들어 둔다)
 *  - 방에 개발 저장소(devRepo, "owner/name")가 지정돼 있으면 <workdirs>/<roomId>/<name> 에 GitHub 에서 받아 그 안에서 작업한다.
 * 받기(git clone)는 처음 한 번만 한다. 그 뒤의 pull/commit/push 는 에이전트가 직접 git 명령으로 한다.
 * 인증은 서버 PC 의 git 설정(자격 증명 관리자, `gh auth setup-git`)을 그대로 쓴다. 이 모듈은 토큰을 다루지 않는다.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_.-]{1,100}$/;
const CLONE_TIMEOUT_MS = Number(process.env.DEV_CLONE_TIMEOUT_MS) || 10 * 60_000;

/**
 * 사용자가 적은 저장소 표기를 "owner/name" 으로 정리한다. GitHub 만 받는다.
 * 허용: "owner/name", "https://github.com/owner/name(.git)", "github.com/owner/name". 그 밖은 null.
 */
export function normalizeRepo(input: string): string | null {
  let s = input.trim();
  s = s.replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!REPO_RE.test(s)) return null;
  const name = s.split('/')[1]!;
  if (name === '.' || name === '..') return null;
  return s;
}

export interface Workspace {
  dir: string;
  /** 지정된 개발 저장소 ("owner/name") */
  repo?: string;
}

export class Workspaces {
  private cloning = new Map<string, Promise<void>>();

  constructor(private root: string) {}

  /** 방 폴더 (저장소 유무와 무관) */
  roomDir(roomId: string): string {
    return path.join(this.root, roomId);
  }

  dirFor(roomId: string, repo?: string): string {
    return repo ? path.join(this.roomDir(roomId), repo.split('/')[1]!) : this.roomDir(roomId);
  }

  /** 저장소를 받아야 하는 상태인지 (지정돼 있는데 아직 안 받음) */
  needsClone(roomId: string, repo?: string): boolean {
    return !!repo && !fs.existsSync(path.join(this.dirFor(roomId, repo), '.git'));
  }

  /** 작업 폴더를 준비한다. 저장소가 지정돼 있고 아직 없으면 받는다(같은 방의 동시 호출은 한 번만). 실패하면 한국어 사유로 throw. */
  async prepare(roomId: string, repo?: string): Promise<Workspace> {
    const dir = this.dirFor(roomId, repo);
    fs.mkdirSync(this.roomDir(roomId), { recursive: true });
    if (!repo) {
      await this.initStandalone(dir);
      return { dir };
    }
    if (this.needsClone(roomId, repo)) {
      const key = `${roomId}\n${repo}`;
      let p = this.cloning.get(key);
      if (!p) {
        p = this.clone(repo, dir).finally(() => this.cloning.delete(key));
        this.cloning.set(key, p);
      }
      await p;
    }
    return { dir, repo };
  }

  /**
   * 저장소가 없는 방의 폴더를 독립된 git 저장소로 만들어 둔다(처음 한 번).
   * 작업 폴더가 서버 자신의 저장소(aiagent) 안에 있으므로, 이렇게 해 두지 않으면 에이전트의 git 명령이
   * 바깥의 서버 저장소에 적용되어 서버 코드의 브랜치나 커밋을 건드릴 수 있다. 실패해도 턴은 진행한다.
   */
  private initStandalone(dir: string): Promise<void> {
    if (fs.existsSync(path.join(dir, '.git'))) return Promise.resolve();
    return new Promise((resolve) => {
      execFile('git', ['init', '--quiet', dir], { timeout: 30_000, windowsHide: true }, () => resolve());
    });
  }

  private clone(repo: string, dir: string): Promise<void> {
    return new Promise((resolve, reject) => {
      // 받다 만 폴더가 남아 있으면 git 이 거부하므로, .git 이 없는 빈 폴더/찌꺼기는 지우고 시작한다
      try {
        if (fs.existsSync(dir) && !fs.existsSync(path.join(dir, '.git'))) fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* git 이 알려 준다 */
      }
      execFile(
        'git',
        ['clone', '--', `https://github.com/${repo}.git`, dir],
        // 암호를 물으며 멈추지 않게 한다(인증이 없으면 바로 실패)
        { timeout: CLONE_TIMEOUT_MS, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } },
        (err, _stdout, stderr) => {
          if (!err) return resolve();
          const tail = String(stderr || err.message).trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 400);
          const hint = /not found|authentication|could not read|denied|403|401/i.test(tail)
            ? ' 저장소 이름이 맞는지, 비공개 저장소라면 서버 PC 에서 GitHub 로그인(`gh auth login` 후 `gh auth setup-git`)이 되어 있는지 확인하세요.'
            : '';
          reject(new Error(`저장소 ${repo} 를 받지 못했습니다.${hint} [원문] ${tail}`));
        },
      );
    });
  }
}
