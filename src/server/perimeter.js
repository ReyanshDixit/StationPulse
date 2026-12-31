import http from 'node:http';
import { performance } from 'node:perf_hooks';

export const HTTP_LIMITS = Object.freeze({
  maxTargetBytes: 4096,
  maxHeaderBytes: 8192,
  maxBodyBytes: 1024 * 1024,
  readPerMinute: 120,
  writePerMinute: 30,
  activeApiRequests: 16,
  activeApiReads: 12,
  activeApiWrites: 12,
  headersTimeoutMs: 5000,
  requestTimeoutMs: 15000,
  socketTimeoutMs: 25000,
  keepAliveTimeoutMs: 5000,
  connections: 64,
});

export function perimeterError(statusCode, code, message) {
  return Object.assign(new Error(message), { statusCode, code, perimeterSafe: true });
}

export function loopbackBindHost(host, { deployed = false } = {}) {
  const value = String(host).toLowerCase();
  if (value === 'localhost' || value === '127.0.0.1') return '127.0.0.1';
  if (value === '::1') return '::1';
  throw new Error('StationPulse must bind to localhost, 127.0.0.1 or ::1.');
}

function isLoopbackPeer(address) {
  return address === '::1' || /^127(?:\.\d{1,3}){3}$/.test(address || '') ||
    /^::ffff:127(?:\.\d{1,3}){3}$/i.test(address || '');
}

export function validateLocalRequest(req, { deployed = false, publicHost = '' } = {}) {
  if (deployed) {
    if (!isLoopbackPeer(req.socket?.remoteAddress)) {
      throw perimeterError(403, 'LOCAL_ONLY', 'Only the same-host TLS reverse proxy is allowed.');
    }
    const host = req.headers.host;
    if (req.headersDistinct?.host?.length !== 1 || typeof host !== 'string' ||
        host.toLowerCase() !== publicHost && !new RegExp('^' + publicHost.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':[1-9]\\d{0,4}$').test(host.toLowerCase())) {
      throw perimeterError(403, 'HOST_DENIED', 'Untrusted request host.');
    }
    const proto = req.headers['x-forwarded-proto'];
    if (proto !== 'https') {
      throw perimeterError(403, 'FORWARDED_HEADER_DENIED', 'Deployed mode requires HTTPS at the proxy.');
    }
    if (Object.keys(req.headers).some((name) =>
      ['forwarded', 'x-real-ip', 'x-client-ip', 'true-client-ip', 'cf-connecting-ip', 'via', 'proxy-authorization'].includes(name) ||
      (name.startsWith('x-forwarded-') && !['x-forwarded-proto', 'x-forwarded-host', 'x-forwarded-for'].includes(name))
    )) {
      throw perimeterError(403, 'FORWARDED_HEADER_DENIED', 'Proxy metadata is not accepted.');
    }
    const forwardedHost = req.headers['x-forwarded-host'];
    if (forwardedHost !== undefined && forwardedHost.toLowerCase() !== host.toLowerCase()) {
      throw perimeterError(403, 'HOST_DENIED', 'Untrusted forwarded host.');
    }
    const origin = 'https://' + publicHost;
    const supplied = req.headers.origin;
    if (supplied !== undefined && (req.headersDistinct?.origin?.length > 1 || supplied !== origin)) {
      throw perimeterError(403, 'ORIGIN_DENIED', 'Untrusted request origin.');
    }
    const referer = req.headers.referer;
    if (referer !== undefined) {
      try {
        const ref = new URL(referer);
        if (req.headersDistinct?.referer?.length > 1 || ref.origin !== origin || ref.username || ref.password) throw new Error();
      } catch {
        throw perimeterError(403, 'ORIGIN_DENIED', 'Untrusted request origin.');
      }
    }
    if (req.headers['sec-fetch-site'] !== undefined &&
      !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) {
      throw perimeterError(403, 'ORIGIN_DENIED', 'Cross-origin requests are not accepted.');
    }
    return origin;
  }
  if (!isLoopbackPeer(req.socket?.remoteAddress)) {
    throw perimeterError(403, 'LOCAL_ONLY', 'Only local loopback clients are allowed.');
  }
  const host = req.headers.host;
  const hostCount = req.headersDistinct?.host?.length ?? Number(typeof host === 'string');
  const match = typeof host === 'string' && /^(localhost|127\.0\.0\.1|\[::1\])(?::([1-9]\d{0,4}))?$/i.exec(host);
  if (hostCount !== 1 || !match || Number(match[2] || 80) !== req.socket.localPort) {
    throw perimeterError(403, 'HOST_DENIED', 'Untrusted request host.');
  }
  if (Object.keys(req.headers).some((name) =>
    name === 'forwarded' || name.startsWith('x-forwarded-') ||
    ['x-real-ip', 'x-client-ip', 'true-client-ip', 'cf-connecting-ip', 'via', 'proxy-authorization'].includes(name)
  )) {
    throw perimeterError(403, 'FORWARDED_HEADER_DENIED', 'Proxy metadata is not accepted by the local application.');
  }
  const origin = new URL('http://' + host.toLowerCase()).origin;
  const supplied = req.headers.origin;
  if (supplied !== undefined &&
    (req.headersDistinct?.origin?.length > 1 || supplied !== origin)) {
    throw perimeterError(403, 'ORIGIN_DENIED', 'Untrusted request origin.');
  }
  const referer = req.headers.referer;
  if (referer !== undefined) {
    try {
      const ref = new URL(referer);
      if (req.headersDistinct?.referer?.length > 1 || ref.origin !== origin || ref.username || ref.password) {
        throw new Error();
      }
    } catch {
      throw perimeterError(403, 'ORIGIN_DENIED', 'Untrusted request origin.');
    }
  }
  if (req.headers['sec-fetch-site'] !== undefined &&
    !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) {
    throw perimeterError(403, 'ORIGIN_DENIED', 'Cross-origin requests are not accepted.');
  }
  return origin;
}

export function parseRequestTarget(target, origin) {
  if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//') || target.includes('#') ||
    Buffer.byteLength(target) > HTTP_LIMITS.maxTargetBytes || /[\x00-\x20\x7f]/.test(target)) {
    throw perimeterError(400, 'BAD_URL', 'Invalid request target.');
  }
  const rawPath = target.split('?')[0];
  if (/%2f|%5c/i.test(rawPath) || rawPath.includes('\\')) {
    throw perimeterError(403, 'PATH_DENIED', 'Invalid path.');
  }
  try {
    const decoded = decodeURIComponent(rawPath);
    if (/[\x00-\x1f\x7f\\]/.test(decoded) ||
      decoded.split('/').some((part) => part === '.' || part === '..')) {
      throw perimeterError(403, 'PATH_DENIED', 'Invalid path.');
    }
    const url = new URL(target, origin);
    if (url.origin !== origin) throw perimeterError(403, 'PATH_DENIED', 'Invalid path.');
    return url;
  } catch (err) {
    if (err.statusCode) throw err;
    throw perimeterError(400, 'BAD_URL', 'Invalid request target.');
  }
}

export function applySecurityHeaders(res, requestId, { deployed = false } = {}) {
  res.setHeader('X-Request-ID', requestId);
  res.setHeader('X-Correlation-ID', requestId);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'");
  res.setHeader('Cache-Control', 'no-store');
  if (deployed) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

function apiKind(method) {
  return ['GET', 'HEAD', 'OPTIONS'].includes(method) ? 'read' : 'write';
}

export function createRateLimiter({ now = () => performance.now() } = {}) {
  const queues = { read: [], write: [] };
  let admitted = 0;
  let rejected = 0;
  const prune = (queue, current) => {
    while (queue.length && current - queue[0] >= 60000) queue.shift();
  };
  const limitRequest = method => {
    const kind = apiKind(method);
    const current = now();
    const queue = queues[kind];
    const limit = kind === 'read' ? HTTP_LIMITS.readPerMinute : HTTP_LIMITS.writePerMinute;
    prune(queue, current);
    if (queue.length >= limit) {
      rejected++;
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((60000 - (current - queue[0])) / 1000)) };
    }
    queue.push(current);
    admitted++;
    return { allowed: true };
  };
  limitRequest.snapshot = () => {
    const current = now();
    prune(queues.read, current); prune(queues.write, current);
    return Object.freeze({ read_window: queues.read.length, write_window: queues.write.length, admitted, rejected });
  };
  return Object.freeze(limitRequest);
}

export function createApiAdmission() {
  const active = { read: 0, write: 0 };
  let peak = 0;
  let admitted = 0;
  let rejected = 0;
  const acquire = (method) => {
    const kind = apiKind(method);
    const limit = kind === 'write' ? HTTP_LIMITS.activeApiWrites : HTTP_LIMITS.activeApiReads;
    if (active[kind] >= limit || active.read + active.write >= HTTP_LIMITS.activeApiRequests) {
      rejected++;
      return null;
    }
    active[kind]++;
    admitted++;
    peak = Math.max(peak, active.read + active.write);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active[kind]--;
    };
  };
  return Object.freeze({
    acquire,
    snapshot: () => Object.freeze({ active_reads: active.read, active_writes: active.write, active_total: active.read + active.write, peak_active: peak, admitted, rejected }),
  });
}

export function createLocalHttpServer(listener) {
  const server = http.createServer({
    maxHeaderSize: HTTP_LIMITS.maxHeaderBytes,
    headersTimeout: HTTP_LIMITS.headersTimeoutMs,
    requestTimeout: HTTP_LIMITS.requestTimeoutMs,
    keepAliveTimeout: HTTP_LIMITS.keepAliveTimeoutMs,
    connectionsCheckingInterval: 1000,
    requireHostHeader: true,
  }, listener);
  server.on('checkContinue', listener);
  server.on('checkExpectation', listener);
  server.maxHeadersCount = 64;
  server.maxConnections = HTTP_LIMITS.connections;
  server.maxRequestsPerSocket = 256;
  server.setTimeout(HTTP_LIMITS.socketTimeoutMs, (socket) => socket.destroy());
  return server;
}
