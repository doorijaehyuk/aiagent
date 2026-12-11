/**
 * 경로 상수 + .env 로딩. 다른 모듈(특히 어댑터)이 import 되기 전에 가장 먼저 import 되어야 한다.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 저장소 루트 (D:\dev\aiagent) — cwd 와 무관 */
export const REPO_ROOT = path.resolve(here, '..', '..');
dotenv.config({ path: path.join(REPO_ROOT, '.env'), quiet: true });

/** 기본 <repo>/data. 테스트용으로 env DATA_DIR 로 바꿀 수 있다. */
export const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(REPO_ROOT, 'data');
export const DB_PATH = path.join(DATA_DIR, 'app.db');
export const WORKDIRS_DIR = path.join(DATA_DIR, 'workdirs');
export const WEB_DIST = path.join(REPO_ROOT, 'web', 'dist');
