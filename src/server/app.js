import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../config.js';
import { handleApiRequest, sendError } from './routes.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function applyCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

function serveStaticFile(req, res, publicDir, pathname) {
  const safePublicDir = path.resolve(publicDir);
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  // Normalize and prevent path traversal outside publicDir
  const requestedRelative = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  if (requestedRelative.includes('\0')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  let resolvedPath = path.resolve(safePublicDir, requestedRelative);
  if (resolvedPath !== safePublicDir && !resolvedPath.startsWith(safePublicDir + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  let stat = null;
  try {
    stat = fs.statSync(resolvedPath);
  } catch {
    stat = null;
  }

  if (stat && stat.isDirectory()) {
    resolvedPath = path.join(resolvedPath, 'index.html');
    try {
      stat = fs.statSync(resolvedPath);
    } catch {
      stat = null;
    }
  }

  // SPA fallback for non-/api/ GET/HEAD routes without an existing file
  if (!stat || !stat.isFile()) {
    const ext = path.extname(requestedRelative);
    if (!ext) {
      const indexPath = path.join(safePublicDir, 'index.html');
      try {
        const indexStat = fs.statSync(indexPath);
        if (indexStat.isFile()) {
          resolvedPath = indexPath;
          stat = indexStat;
        }
      } catch {
        stat = null;
      }
    }
  }

  if (!stat || !stat.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const cacheControl = ext === '.html' ? 'no-cache' : 'public, max-age=300';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Cache-Control': cacheControl,
  });

  if ((req.method || 'GET').toUpperCase() === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(resolvedPath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    res.end('Internal Server Error');
  });
  stream.pipe(res);
}

/**
 * Create a Node http.Server request listener wired to the provided SQLite DatabaseSync handle.
 */
export function createApp({ db, publicDir = CONFIG.PUBLIC_DIR } = {}) {
  if (!db) {
    throw new Error('createApp requires a valid SQLite database instance ({ db }).');
  }

  return (req, res) => {
    applyCorsHeaders(res);

    const method = (req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let url;
    try {
      const host = req.headers?.host || `${CONFIG.HOST}:${CONFIG.PORT}`;
      url = new URL(req.url || '/', `http://${host}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: { code: 'BAD_URL', message: 'Invalid request URL.' } }));
      return;
    }

    const rawPath = (req.url || '/').split('?')[0];
    if (/(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(rawPath) || /%2f/i.test(rawPath) || rawPath.includes('\\') || /%5c/i.test(rawPath)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      Promise.resolve(handleApiRequest(req, res, { db, url })).catch((err) => {
        if (!res.headersSent) {
          sendError(res, err);
        } else {
          res.end();
        }
      });
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    serveStaticFile(req, res, publicDir, url.pathname);
  };
}
