import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { CONFIG, isDeployedMode } from '../config.js';
import { handleApiRequest, sendJson, createApiMutationStore } from './routes.js';
import {
  applySecurityHeaders, createRateLimiter, createApiAdmission, HTTP_LIMITS, parseRequestTarget,
  perimeterError, validateLocalRequest,
} from './perimeter.js';
import { createGenerationManager } from './generation.js';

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

function pathStat(root, relative, indexAllowed = true) {
  let file = root;
  let stat;
  for (const part of relative.split('/').filter(Boolean)) {
    if (part.startsWith('.')) throw perimeterError(403, 'PATH_DENIED', 'Invalid path.');
    file = path.join(file, part);
    try { stat = fs.lstatSync(file); } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
      throw err;
    }
    if (stat.isSymbolicLink()) throw perimeterError(403, 'PATH_DENIED', 'Invalid path.');
  }
  if (!stat) return null;
  if (stat.isDirectory()) return indexAllowed ? pathStat(root, path.relative(root, path.join(file, 'index.html')).split(path.sep).join('/'), false) : null;
  if (!stat.isFile()) return null;
  return file;
}

function serveStaticFile(req, res, publicDir, pathname) {
  let descriptor;
  try {
    const root = fs.realpathSync(publicDir);
    const decoded = decodeURIComponent(pathname);
    const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    let filename = pathStat(root, relative);
    if (!filename && !path.extname(relative)) filename = pathStat(root, 'index.html');
    if (!filename) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filename).toLowerCase();
    if (!Object.hasOwn(MIME_TYPES, ext)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const canonical = fs.realpathSync(filename);
    if (!canonical.startsWith(root + path.sep) || canonical !== filename) {
      throw perimeterError(403, 'PATH_DENIED', 'Invalid path.');
    }
    descriptor = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(descriptor);
    const checked = fs.lstatSync(filename);
    if (!stat.isFile() || stat.nlink !== 1 || checked.nlink !== 1 || checked.isSymbolicLink() || stat.dev !== checked.dev || stat.ino !== checked.ino ||
      fs.realpathSync(filename) !== canonical) {
      throw perimeterError(403, 'PATH_DENIED', 'Invalid path.');
    }
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext],
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
    });
    if (req.method === 'HEAD') {
      fs.closeSync(descriptor);
      descriptor = undefined;
      res.end();
      return;
    }
    const stream = fs.createReadStream(filename, { fd: descriptor, autoClose: true });
    descriptor = undefined;
    stream.on('error', () => res.destroy());
    res.once('close', () => stream.destroy());
    stream.pipe(res);
  } catch (err) {
    if (descriptor !== undefined) { try { fs.closeSync(descriptor); } catch {} }
    if (!res.headersSent) {
      const denied = err?.statusCode === 403 || err?.code === 'ELOOP';
      res.writeHead(denied ? 403 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(denied ? 'Forbidden' : 'Internal Server Error');
    } else res.destroy();
  }
}

function responseError(res, error) {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  const safe = error?.perimeterSafe === true && Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode <= 599
    ? error : perimeterError(500, 'INTERNAL_ERROR', 'An unexpected error occurred.');
  sendJson(res, safe.statusCode, { ok: false, error: { code: safe.code, message: safe.message } });
}

function rejectRequest(res, error) {
  res.setHeader('Connection', 'close');
  responseError(res, error);
}

function handleOptions(req, res, origin) {
  const method = req.headers['access-control-request-method'];
  const names = (req.headers['access-control-request-headers'] || '').toLowerCase().split(',').map((v) => v.trim()).filter(Boolean);
  if ((method && !['GET', 'HEAD', 'POST'].includes(method)) ||
    names.some((name) => !['content-type', 'idempotency-key', 'x-request-id', 'x-correlation-id', 'x-stationpulse-actor'].includes(name))) {
    throw perimeterError(403, 'PREFLIGHT_DENIED', 'Unsupported preflight.');
  }
  if (req.headers.origin === origin) {
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Idempotency-Key, X-Request-ID, X-Correlation-ID, X-StationPulse-Actor');
  }
  res.writeHead(204);
  res.end();
}

export function createApp({ db, publicDir = CONFIG.PUBLIC_DIR, dbPath, onGenerationChange, auth = null, oidc = null, logger = (line) => console.log(line) } = {}) {
  if (!db) throw new Error('createApp requires a valid SQLite database instance ({ db }).');
  if ((CONFIG.MODE === 'organization' || process.env.STATIONPULSE_MODE === 'organization') && !auth) throw new Error('Organization mode requires organization authentication.');
  if(auth)auth.verifyPublicRoot(publicDir);
  const generation = createGenerationManager({ db, dbPath, onGenerationChange });
  const limit = createRateLimiter();
  const idempotencyStore = createApiMutationStore();
  const admission = createApiAdmission();
  const listener = (req, res) => {
    const requestId = randomUUID();
    const start = performance.now();
    const method = (req.method || 'GET').toUpperCase();
    let kind = 'rejected';
    let logged = false;
    function log(outcome) {
      if (logged) return;
      logged = true;
      try {
        logger(JSON.stringify({
          event: 'http_request', request_id: requestId, correlation_id: requestId,
          method: ['GET', 'HEAD', 'POST', 'OPTIONS', 'PUT', 'PATCH', 'DELETE'].includes(method) ? method : 'OTHER',
          route_kind: kind, status: res.statusCode, outcome,
          duration_ms: Math.round((performance.now() - start) * 100) / 100,
        }));
      } catch {}
    }
    res.once('finish', () => log('complete'));
    res.once('close', () => log('aborted'));
    applySecurityHeaders(res, requestId, { deployed: isDeployedMode() });
    let url;
    let origin;
    try {
      origin = validateLocalRequest(req, { deployed: isDeployedMode(), publicHost: CONFIG.PUBLIC_HOST });
      url = parseRequestTarget(req.url, origin);
      if (req.headers.origin === origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      const isApi = url.pathname === '/api' || url.pathname.startsWith('/api/');
      kind = isApi ? 'api' : 'static';
      const declaredBodyLength = req.headers['content-length'];
      if (declaredBodyLength !== undefined && BigInt(declaredBodyLength) > BigInt(HTTP_LIMITS.maxBodyBytes)) {
        rejectRequest(res, perimeterError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 1048576 bytes.'));
        return;
      }
      if (method !== 'POST' && (req.headers['transfer-encoding'] !== undefined || Number(declaredBodyLength || 0) > 0)) {
        rejectRequest(res, perimeterError(400, 'BODY_NOT_ALLOWED', 'Only POST requests may carry a request body.'));
        return;
      }
      if (req.headers.expect !== undefined) {
        rejectRequest(res, perimeterError(417, 'EXPECTATION_FAILED', 'Expect request headers are not supported.'));
        return;
      }
      if (isApi) {
        const allowed = limit(method);
        if (!allowed.allowed) {
          res.setHeader('Retry-After', String(allowed.retryAfter));
          rejectRequest(res, perimeterError(429, 'RATE_LIMITED', 'Local API rate limit exceeded. Retry later.'));
          return;
        }
      }
      if (method === 'OPTIONS') return handleOptions(req, res, origin);
      if (isApi) {
        const release = admission.acquire(method);
        if (!release) {
          res.setHeader('Retry-After', '1');
          rejectRequest(res, perimeterError(503, 'API_BUSY', 'Too many active local API requests.'));
          return;
        }
        const captured = generation.current();
        Promise.resolve().then(() => handleApiRequest(req, res, {
          db: captured, url, requestId, idempotencyStore, auth, oidc, origin,
          rotateGeneration: () => generation.rotate(captured, admission.snapshot().active_total),
        })).catch((err) => responseError(res, err)).finally(() => {
          release();
          try { generation.release(captured); } catch {}
        });
        return;
      }
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD, OPTIONS' });
        res.end('Method Not Allowed');
        return;
      }
      serveStaticFile(req, res, publicDir, url.pathname);
    } catch (err) {
      rejectRequest(res, err);
    }
  };
  listener.closeOwnedDatabase = () => admission.snapshot().active_total === 0 && generation.closeOwned();
  listener.capacitySnapshot = () => Object.freeze({ rate: limit.snapshot(), admission: admission.snapshot(), mutations: idempotencyStore.snapshot() });
  return listener;
}
