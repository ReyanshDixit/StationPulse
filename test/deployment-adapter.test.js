import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CONFIG } from '../src/config.js';
import { validateLocalRequest, loopbackBindHost } from '../src/server/perimeter.js';
import { initDatabase } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/server/app.js';

const req = (headers, remoteAddress = '127.0.0.1') => ({
  headers, headersDistinct: Object.fromEntries(Object.keys(headers).map(k => [k, [headers[k]]])),
  socket: { remoteAddress, localPort: 3000 },
});

test('deployed perimeter requires public host and https proxy, default stays loopback-only', () => {
  assert.equal(loopbackBindHost('127.0.0.1'), '127.0.0.1');
  assert.throws(() => loopbackBindHost('0.0.0.0'), /must bind/);
  assert.throws(() => loopbackBindHost('0.0.0.0', { deployed: true }), /must bind/);
  const deployed = { deployed: true, publicHost: 'pulse.example.test' };
  assert.equal(validateLocalRequest(req({ host: 'pulse.example.test', 'x-forwarded-proto': 'https', origin: 'https://pulse.example.test' }), deployed), 'https://pulse.example.test');
  assert.throws(() => validateLocalRequest(req({ host: 'evil.example.test', 'x-forwarded-proto': 'https' }), deployed), /host/i);
  assert.throws(() => validateLocalRequest(req({ host: 'pulse.example.test', 'x-forwarded-proto': 'http' }), deployed), /HTTPS/);
  assert.throws(() => validateLocalRequest(req({ host: 'pulse.example.test' }, '203.0.113.9'), deployed), /proxy/);
  assert.throws(() => validateLocalRequest(req({ host: 'pulse.example.test', 'x-forwarded-proto': 'https', 'x-real-ip': '203.0.113.9' }), deployed), /Proxy metadata/);
  assert.throws(() => validateLocalRequest(req({ host: 'pulse.example.test', 'x-forwarded-proto': 'https' })), /host/i);
});

test('deployed mode refuses to start without recorded approval and organization mode', () => {
  const base = { ...process.env, STATIONPULSE_LLM_PROVIDER: 'none' };
  const run = env => spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./src/config.js')"], {
    cwd: path.resolve(import.meta.dirname, '..'), env: { ...base, ...env }, encoding: 'utf8',
  });
  assert.notEqual(run({ STATIONPULSE_DEPLOYED_MODE: 'true', STATIONPULSE_MODE: 'simulation' }).status, 0);
  assert.notEqual(run({ STATIONPULSE_DEPLOYED_MODE: 'true', STATIONPULSE_MODE: 'organization' }).status, 0);
  const approved = run({
    STATIONPULSE_DEPLOYED_MODE: 'true', STATIONPULSE_MODE: 'organization',
    STATIONPULSE_DEPLOYMENT_APPROVED_BY: 'owner', STATIONPULSE_DEPLOYMENT_APPROVED_AT: new Date().toISOString(),
    STATIONPULSE_PUBLIC_HOST: 'pulse.example.test', STATIONPULSE_DEPLOYMENT_APPROVED_FOR: 'pulse.example.test',
    STATIONPULSE_AUTH_FILE: '/tmp/accounts.json', STATIONPULSE_PROVENANCE_KEY_FILE: '/tmp/provenance.key', STATIONPULSE_DB_PATH: '/tmp/pulse.db',
  });
  assert.equal(approved.status, 0, approved.stderr);
});

test('deployed readiness is unauthenticated and minimal, reset is disabled', async t => {
  const old = { DEPLOYED_MODE: CONFIG.DEPLOYED_MODE, MODE: CONFIG.MODE, PUBLIC_HOST: CONFIG.PUBLIC_HOST };
  Object.assign(CONFIG, { DEPLOYED_MODE: true, MODE: 'organization', PUBLIC_HOST: 'pulse.example.test' });
  const db = initDatabase(':memory:');
  seedDatabase(db);
  const auth = {
    identify: () => null, session: () => ({ mode: 'organization', authenticated: false, user: null }),
    verifyPublicRoot: () => {}, isTechnician: () => false, hasAccount: () => false,
  };
  const server = http.createServer(createApp({ db, auth, logger: () => {} }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { Object.assign(CONFIG, old); await new Promise(r => server.close(r)); db.close(); });
  const { port } = server.address();
  const headers = { Host: 'pulse.example.test', 'X-Forwarded-Proto': 'https' };
  const call = (method, pathname, extra = {}, body) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: pathname, method, headers: { ...headers, ...extra } }, res => {
      const parts = [];
      res.on('data', part => parts.push(part));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(Buffer.concat(parts)) }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const ready = await call('GET', '/api/ready');
  assert.equal(ready.status, 200);
  assert.deepEqual(ready.body.data, { status: 'ready' });
  assert.match(ready.headers['strict-transport-security'] || '', /max-age/);
  const reset = await call('POST', '/api/demo/reset',
    { 'Content-Type': 'application/json', Origin: 'https://pulse.example.test', 'X-StationPulse-Actor': 'operator' },
    JSON.stringify({ actor_role: 'ops', confirmation: 'CREATE_NEW_SIMULATION' }));
  assert.equal(reset.status, 401);
});

test('sessions persist in the database and deployed cookies are Secure', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-auth-'));
  const file = path.join(dir, 'accounts.json');
  const { scryptSync, randomBytes } = await import('node:crypto');
  const salt = randomBytes(16);
  const hash = scryptSync('correct horse battery staple', salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  fs.writeFileSync(file, JSON.stringify({ version: 1, accounts: [{ username: 'operator', role: 'ops', salt: salt.toString('hex'), password_hash: hash.toString('hex') }] }), { mode: 0o600 });
  const old = { DEPLOYED_MODE: CONFIG.DEPLOYED_MODE, MODE: CONFIG.MODE };
  Object.assign(CONFIG, { DEPLOYED_MODE: true, MODE: 'organization' });
  t.after(() => Object.assign(CONFIG, old));
  const { createOrganizationAuth } = await import('../src/server/auth.js');
  const { DatabaseSync } = await import('node:sqlite');
  const sessionFile = path.join(dir, 'sessions.db');
  const db = new DatabaseSync(sessionFile);
  t.after(() => db.close());
  const auth = createOrganizationAuth({ file });
  auth.attachSessionFile(sessionFile);
  let cookie = '';
  const res = { destroyed: false, writableEnded: false, setHeader: (k, v) => { if (k === 'Set-Cookie') cookie = v; } };
  await auth.login({ headers: {} }, res, { username: 'operator', password: 'correct horse battery staple' });
  assert.match(cookie, /Secure/);
  assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n, 1);
  const auth2 = createOrganizationAuth({ file });
  auth2.attachSessionFile(sessionFile);
  assert.equal(auth2.identify({ headers: { cookie: cookie.split(';')[0] } })?.username, 'operator');
  auth2.logout({ headers: { cookie: cookie.split(';')[0] } }, res);
  assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n, 0);
});
