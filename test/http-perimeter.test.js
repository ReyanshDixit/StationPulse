import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server/app.js';
import {
  createLocalHttpServer, createRateLimiter, HTTP_LIMITS, loopbackBindHost,
} from '../src/server/perimeter.js';
import { appendAuditEvent, initDatabase, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';

const RESET_BODY = { actor_role: 'ops', confirmation: 'CREATE_NEW_SIMULATION' };

function request(port, target, { method = 'GET', headers = {}, body, headersOnly = false } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      hostname: '127.0.0.1', port, path: target, method, agent: false,
      headers: { ...(data !== undefined ? { 'Content-Type': 'application/json', ...(Object.keys(headers).some((name) => name.toLowerCase() === 'transfer-encoding') ? {} : { 'Content-Length': Buffer.byteLength(data) }) } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString();
        let json;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, raw, json });
        if (headersOnly) req.destroy();
      });
    });
    req.on('error', reject);
    if (headersOnly) req.flushHeaders(); else req.end(data);
  });
}

async function withServer(fn, { dbPath, publicDir, onRequest, setup } = {}) {
  const db = initDatabase(dbPath || ':memory:');
  seedDatabase(db);
  setup?.(db);
  const logs = [];
  const app = createApp({ db, dbPath, publicDir, logger: (line) => logs.push(JSON.parse(line)) });
  const server = createLocalHttpServer((req, res) => { app(req, res); onRequest?.(req); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try { return await fn({ port, db, logs, server }); }
  finally {
    await new Promise((resolve) => server.close(resolve));
    if (!app.closeOwnedDatabase()) { try { db.close(); } catch {} }
  }
}

test('bind host is pinned to loopback; HTTP server caps are active', async () => {
  assert.equal(loopbackBindHost('localhost'), '127.0.0.1');
  assert.equal(loopbackBindHost('127.0.0.1'), '127.0.0.1');
  assert.equal(loopbackBindHost('::1'), '::1');
  for (const unsafe of ['0.0.0.0', '::', '192.168.1.1', 'example.test']) {
    assert.throws(() => loopbackBindHost(unsafe));
  }
  await withServer(({ server }) => {
    assert.equal(server.headersTimeout, HTTP_LIMITS.headersTimeoutMs);
    assert.equal(server.requestTimeout, HTTP_LIMITS.requestTimeoutMs);
    assert.equal(server.timeout, HTTP_LIMITS.socketTimeoutMs);
    assert.equal(server.maxConnections, HTTP_LIMITS.connections);
    assert.equal(server.maxHeadersCount, 64);
  });
});

test('Host, Origin, forwarded metadata, cross-site headers and absolute URLs fail closed', async () => {
  await withServer(async ({ port, logs }) => {
    const origin = 'http://127.0.0.1:' + port;
    const good = await request(port, '/api/health', { headers: { Origin: origin, 'X-Request-ID': 'FIXTURE_PRIVATE_CLIENT_ID' } });
    assert.equal(good.status, 200);
    assert.equal(good.headers['access-control-allow-origin'], origin);
    assert.match(good.headers['x-request-id'], /^[0-9a-f-]{36}$/);
    assert.equal(good.headers['x-request-id'], good.headers['x-correlation-id']);
    assert.match(good.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(good.headers['x-content-type-options'], 'nosniff');
    assert.equal(good.headers['cache-control'], 'no-store');
    const rejected = [
      { Host: 'attacker.test:' + port },
      { Host: '127.0.0.1:1' },
      { Host: '127.0.0.1.evil.test:' + port },
      { Origin: 'http://attacker.test' },
      { Origin: 'null' },
      { Origin: 'http://localhost:' + port },
      { Referer: 'http://other.test/FIXTURE_PRIVATE_REFERRER' },
      { 'Sec-Fetch-Site': 'cross-site' },
      { Forwarded: 'for=127.0.0.1' },
      { 'X-Forwarded-For': '127.0.0.1' },
      { 'X-Forwarded-Host': 'localhost:' + port },
      { 'X-Real-IP': '127.0.0.1' },
    ];
    for (const headers of rejected) {
      const result = await request(port, '/api/health', { headers });
      assert.equal(result.status, 403, JSON.stringify(headers));
      assert.equal(result.headers['access-control-allow-origin'], undefined);
    }
    assert.equal((await request(port, 'http://attacker.test/api/health')).status, 400);
    assert.equal((await request(port, '/api/not-found?FIXTURE_PRIVATE_QUERY=1', { method: 'POST', body: { data: 'FIXTURE_PRIVATE_BODY' } })).status, 404);
    assert.equal(logs.length, rejected.length + 3);
    for (const log of logs) {
      assert.equal(log.event, 'http_request');
      assert.equal(log.request_id, log.correlation_id);
      assert.ok(Number.isFinite(log.duration_ms));
      assert.doesNotMatch(JSON.stringify(log), /FIXTURE_|attacker\.test/);
    }
    assert.equal(new Set(logs.map((log) => log.request_id)).size, logs.length);
  });
});

test('same-origin preflight allowlist only, never wildcard CORS', async () => {
  await withServer(async ({ port }) => {
    const origin = 'http://127.0.0.1:' + port;
    const preflight = await request(port, '/api/incidents', { method: 'OPTIONS', headers: {
      Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,idempotency-key',
    } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], origin);
    assert.match(preflight.headers['access-control-allow-headers'], /Idempotency-Key/);
    const cross = await request(port, '/api/incidents', { method: 'OPTIONS', headers: { Origin: 'http://evil.test' } });
    assert.equal(cross.status, 403);
    assert.equal(cross.headers['access-control-allow-origin'], undefined);
    const unsupported = await request(port, '/api/incidents', { method: 'OPTIONS', headers: {
      Origin: origin, 'Access-Control-Request-Method': 'DELETE',
    } });
    assert.equal(unsupported.status, 403);
  });
});

test('read/write quotas are independent, bounded and return Retry-After over actual HTTP', async () => {
  await withServer(async ({ port }) => {
    for (let i = 0; i < HTTP_LIMITS.readPerMinute; i++) {
      assert.equal((await request(port, '/api/health')).status, 200);
    }
    const blockedRead = await request(port, '/api/health');
    assert.equal(blockedRead.status, 429);
    assert.equal(blockedRead.json.error.code, 'RATE_LIMITED');
    assert.ok(Number(blockedRead.headers['retry-after']) >= 1);
    for (let i = 0; i < HTTP_LIMITS.writePerMinute; i++) {
      assert.equal((await request(port, '/api/not-found', { method: 'POST', body: {} })).status, 404);
    }
    const blockedWrite = await request(port, '/api/not-found', { method: 'POST', body: {} });
    assert.equal(blockedWrite.status, 429);
    assert.ok(Number(blockedWrite.headers['retry-after']) >= 1);
    assert.equal((await request(port, '/')).status, 200);
  });
  let now = 0;
  const limiter = createRateLimiter({ now: () => now });
  for (let i = 0; i < HTTP_LIMITS.writePerMinute; i++) assert.equal(limiter('POST').allowed, true);
  now = 59999;
  assert.deepEqual(limiter('POST'), { allowed: false, retryAfter: 1 });
  now = 60000;
  assert.equal(limiter('POST').allowed, true);
});

test('declared oversized request receives real 413 JSON response', async () => {
  await withServer(async ({ port }) => {
    const result = await request(port, '/api/incidents', {
      method: 'POST', headers: { 'Content-Length': String(HTTP_LIMITS.maxBodyBytes + 1), 'Content-Type': 'application/json' }, headersOnly: true,
    });
    assert.equal(result.status, 413);
    assert.equal(result.json.error.code, 'PAYLOAD_TOO_LARGE');
    assert.equal((await request(port, '/api/ready')).status, 200);
  });
});

test('non-POST and Expect requests never bypass the request body cap', async () => {
  await withServer(async ({ port }) => {
    const options = await request(port, '/api/health', { method: 'OPTIONS', headers: { 'Content-Length': String(HTTP_LIMITS.maxBodyBytes + 1) }, headersOnly: true });
    assert.equal(options.status, 413, options.raw);
    assert.equal(options.json.error.code, 'PAYLOAD_TOO_LARGE');
    const chunked = await request(port, '/api/health', { method: 'GET', headers: { 'Transfer-Encoding': 'chunked' }, headersOnly: true });
    assert.equal(chunked.status, 400, chunked.raw);
    assert.equal(chunked.json.error.code, 'BODY_NOT_ALLOWED');
    const getBody = await request(port, '/api/health', { method: 'GET', body: '{}' });
    assert.equal(getBody.status, 400);
    for (const [length, expected] of [[HTTP_LIMITS.maxBodyBytes + 1, 413], [2, 417]]) {
      const outcome = await new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1', port, path: '/api/incidents', method: 'POST',
          headers: { Expect: '100-continue', 'Content-Length': length, 'Content-Type': 'application/json' },
        }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('continue', () => { req.destroy(); reject(new Error('Unexpected 100 Continue')); });
        req.on('error', reject);
        req.end();
      });
      assert.equal(outcome, expected);
    }
    assert.equal((await request(port, '/api/ready')).status, 200);
  });
});

test('static serving blocks traversal and both direct/intermediate symlink escapes while retaining SPA fallback and HEAD', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-static-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const publicDir = path.join(temp, 'public');
  const outside = path.join(temp, 'outside');
  fs.mkdirSync(publicDir);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<main>SIM_FIXTURE</main>');
  fs.writeFileSync(path.join(publicDir, 'app.js'), 'export const fixture = true');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'FIXTURE_PRIVATE_FILE');
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(publicDir, 'direct.txt'));
  fs.symlinkSync(outside, path.join(publicDir, 'outside'));
  await withServer(async ({ port }) => {
    const page = await request(port, '/some/route');
    assert.equal(page.status, 200);
    assert.match(page.raw, /SIM_FIXTURE/);
    const head = await request(port, '/app.js', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.raw, '');
    assert.ok(Number(head.headers['content-length']) > 0);
    assert.equal((await request(port, '/missing.js')).status, 404);
    for (const target of ['/direct.txt', '/outside/secret.txt', '/outside', '/a/%2e./secret.txt', '/%2f../secret.txt', '/a/../secret.txt']) {
      const response = await request(port, target);
      assert.equal(response.status, 403, target);
      assert.doesNotMatch(response.raw, /FIXTURE_PRIVATE_FILE/);
    }
  }, { publicDir });
});

test('static serving refuses hardlinks to private assets, including links created after startup', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-static-hardlink-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const publicDir = path.join(temp, 'public');
  fs.mkdirSync(publicDir);
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<main>SIM_FIXTURE</main>');
  fs.writeFileSync(path.join(publicDir, 'public.json'), '{"public":true}');
  const privateFile = path.join(temp, 'private.json');
  fs.writeFileSync(privateFile, 'FIXTURE_PRIVATE_ASSET', { mode: 0o600 });
  await withServer(async ({ port }) => {
    fs.linkSync(privateFile, path.join(publicDir, 'alias.json'));
    for (const method of ['GET', 'HEAD']) {
      const denied = await request(port, '/alias.json', { method });
      assert.equal(denied.status, 403);
      assert.doesNotMatch(denied.raw, /FIXTURE_PRIVATE_ASSET/);
    }
    const ordinary = await request(port, '/public.json');
    assert.equal(ordinary.status, 200);
    assert.deepEqual(ordinary.json, { public: true });
    assert.equal((await request(port, '/')).status, 200);
  }, { publicDir });
  assert.equal(fs.readFileSync(privateFile, 'utf8'), 'FIXTURE_PRIVATE_ASSET');
});

test('static assets refuse hidden configuration and unsupported private file types', async (t) => {
  const publicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-static-config-'));
  t.after(() => fs.rmSync(publicDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<main>SIM_FIXTURE</main>');
  fs.mkdirSync(path.join(publicDir, 'nested'));
  for (const name of ['.env', 'nested/.env.local', 'config.env', 'stationpulse.db', 'fixture.pem', 'fixture.key', 'private.conf']) {
    fs.writeFileSync(path.join(publicDir, name), 'FIXTURE_PRIVATE_FILE');
  }
  await withServer(async ({ port }) => {
    for (const target of ['/.env', '/%2eenv', '/nested/.env.local']) {
      const response = await request(port, target);
      assert.equal(response.status, 403, target);
      assert.doesNotMatch(response.raw, /FIXTURE_PRIVATE_FILE/);
    }
    for (const target of ['/config.env', '/stationpulse.db', '/fixture.pem', '/fixture.key', '/private.conf']) {
      const response = await request(port, target);
      assert.equal(response.status, 404, target);
      assert.doesNotMatch(response.raw, /FIXTURE_PRIVATE_FILE/);
    }
    assert.equal((await request(port, '/')).status, 200);
    assert.equal((await request(port, '/api/health')).status, 200);
  }, { publicDir });
});

test('explicit reset rotates owned disk DB without erasing old audit; replay uses same generation', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-generations-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const dbPath = path.join(temp, 'initial.db');
  let prior;
  await withServer(async ({ port }) => {
    const wrongRole = await request(port, '/api/demo/reset', { method: 'POST', body: { ...RESET_BODY, actor_role: 'agent' } });
    assert.equal(wrongRole.status, 409);
    const reset = await request(port, '/api/demo/reset', { method: 'POST', body: RESET_BODY, headers: { 'Idempotency-Key': 'fixture-reset' } });
    assert.equal(reset.status, 200, reset.raw);
    assert.equal(reset.json.data.history_preserved, true);
    assert.equal(reset.json.data.previous_audit_head, prior.head_hash);
    assert.match(reset.json.data.generation_id, /^stationpulse-generation-/);
    assert.equal(reset.json.data.audit_chain.valid, true);
    assert.equal(reset.json.data.audit_chain.total_events, prior.total_events - 1);
    assert.doesNotMatch(reset.raw, /initial\.db|\/private\/|\/tmp\//);
    const replay = await request(port, '/api/demo/reset', { method: 'POST', body: RESET_BODY, headers: { 'Idempotency-Key': 'fixture-reset' } });
    assert.equal(replay.status, 200);
    assert.equal(replay.headers['idempotency-replayed'], 'true');
    assert.deepEqual(replay.json, reset.json);
    assert.equal(fs.readdirSync(temp).filter((name) => name.startsWith('stationpulse-generation-')).length, 1);
    const original = initDatabase(dbPath);
    try {
      assert.equal(verifyAuditChain(original).head_hash, prior.head_hash);
      assert.equal(verifyAuditHistory(original).valid, true);
    } finally { original.close(); }
    const ready = await request(port, '/api/ready');
    assert.equal(ready.status, 200);
    assert.equal(ready.json.data.audit_chain.head_hash, reset.json.data.audit_chain.head_hash);
  }, { dbPath, setup(db) {
    appendAuditEvent(db, { eventType: 'SIM_TELEMETRY_INJECTED', actorRole: 'system', actorName: 'Fixture', payload: { fixture: true } });
    prior = verifyAuditChain(db);
  } });
});

test('in-flight request prevents rotation and injected memory DB cannot rotate', async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-busy-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  let notify;
  const begun = new Promise((resolve) => { notify = resolve; });
  await withServer(async ({ port, db }) => {
    const before = verifyAuditChain(db).head_hash;
    let slow;
    const completed = new Promise((resolve, reject) => {
      slow = http.request({ hostname: '127.0.0.1', port, path: '/api/incidents', method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => { res.resume(); res.on('end', resolve); });
      slow.on('error', reject);
      slow.write('{');
    });
    try {
      await begun;
      const busy = await request(port, '/api/demo/reset', { method: 'POST', body: RESET_BODY });
      assert.equal(busy.status, 409, busy.raw);
      assert.equal(busy.json.error.code, 'RESET_BUSY');
      assert.equal(verifyAuditChain(db).head_hash, before);
    } finally {
      slow.end();
      await completed;
    }
    assert.equal(fs.readdirSync(temp).filter((name) => name.startsWith('stationpulse-generation-')).length, 0);
  }, { dbPath: path.join(temp, 'initial.db'), onRequest(req) { if (req.url === '/api/incidents') notify(); } });
  await withServer(async ({ port, db }) => {
    const before = verifyAuditChain(db).head_hash;
    const reset = await request(port, '/api/demo/reset', { method: 'POST', body: RESET_BODY });
    assert.equal(reset.status, 409);
    assert.equal(reset.json.error.code, 'RESET_REQUIRES_NEW_GENERATION');
    assert.equal(verifyAuditChain(db).head_hash, before);
  });
});
