/**
 * web/dist 정적 서빙 + SPA 폴백 (의존성 없이). 존재 여부는 요청 시점에 확인한다
 * (서버 실행 중에 웹을 빌드해도 반영되도록).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
};

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** 처리했으면 true. dist 가 없거나 해당 없는 요청이면 false. */
export function tryServeStatic(distDir: string, req: FastifyRequest, reply: FastifyReply): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const urlPath = (req.url.split('?')[0] ?? '/').split('#')[0] ?? '/';
  if (urlPath === '/api' || urlPath.startsWith('/api/') || urlPath === '/ws') return false;
  const index = path.join(distDir, 'index.html');
  if (!isFile(index)) return false;

  let rel: string;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    rel = urlPath;
  }
  const root = path.resolve(distDir);
  let file = path.resolve(root, '.' + path.posix.normalize('/' + rel));
  if (file !== root && !file.startsWith(root + path.sep)) file = index;
  let isAsset = isFile(file);
  if (!isAsset) {
    // 확장자가 있는 경로(누락된 자산)는 404, 그 외는 SPA 폴백
    if (path.extname(rel)) return false;
    file = index;
    isAsset = true;
  }
  const ext = path.extname(file).toLowerCase();
  reply.header('content-type', MIME[ext] ?? 'application/octet-stream');
  if (file === index) reply.header('cache-control', 'no-cache');
  else if (urlPath.startsWith('/assets/')) reply.header('cache-control', 'public, max-age=31536000, immutable');
  reply.code(200).send(fs.createReadStream(file));
  return true;
}
