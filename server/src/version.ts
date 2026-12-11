/**
 * 지금 돌고 있는 코드의 커밋 + 최근 배포 결과.
 * 커밋은 서버 시작 시 한 번만 읽는다(실행 중에 git pull 이 일어나도 "돌고 있는 코드"는 그대로이므로).
 * 배포 결과는 배포 스크립트(deploy/deploy-windows.ps1)가 쓰는 data/deploy-status.json 을 매번 읽는다.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DeployStatus, VersionInfo } from '../../shared/protocol';
import { DATA_DIR, REPO_ROOT } from './env';

const startedAt = Date.now();
const SHA_RE = /^[0-9a-f]{7,40}$/;

function readCommit(): string | undefined {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return SHA_RE.test(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

const commit = readCommit();

function readDeployStatus(): DeployStatus | undefined {
  try {
    // PowerShell 이 BOM 을 붙여 썼을 수도 있으니 떼고 읽는다
    const raw = fs.readFileSync(path.join(DATA_DIR, 'deploy-status.json'), 'utf8').replace(/^﻿/, '');
    const o = JSON.parse(raw) as Record<string, unknown>;
    if ((o.state !== 'ok' && o.state !== 'failed') || typeof o.commit !== 'string' || !SHA_RE.test(o.commit)) return undefined;
    const at = typeof o.at === 'string' ? Date.parse(o.at) : NaN;
    const status: DeployStatus = { state: o.state, commit: o.commit, at: Number.isFinite(at) ? at : 0 };
    if (typeof o.step === 'string' && o.step) status.step = o.step.slice(0, 200);
    if (typeof o.message === 'string' && o.message) status.message = o.message.slice(0, 1000);
    return status;
  } catch {
    return undefined;
  }
}

export function versionInfo(): VersionInfo {
  const info: VersionInfo = { startedAt };
  if (commit) info.commit = commit;
  const lastDeploy = readDeployStatus();
  if (lastDeploy) info.lastDeploy = lastDeploy;
  return info;
}
