import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { CONFIG } from '../src/config.js';
import { createApiMutationStore, handleApiRequest } from '../src/server/routes.js';
import { initDatabase, verifyAuditChain } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';

const reset = Object.freeze({ actor_role: 'ops', confirmation: 'CREATE_NEW_SIMULATION' });
const guided = Object.freeze({ ...reset, offline_demo: true });
const marker = 'FIXTURE_PROVIDER_MARKER_NOT_A_SECRET';

function configure(t, provider, key = '') {
  const original = { LLM_PROVIDER: CONFIG.LLM_PROVIDER, OPENAI_API_KEY: CONFIG.OPENAI_API_KEY, GEMINI_API_KEY: CONFIG.GEMINI_API_KEY, DEMO_MODE: CONFIG.DEMO_MODE };
  Object.assign(CONFIG, { LLM_PROVIDER: provider, OPENAI_API_KEY: key, GEMINI_API_KEY: key, DEMO_MODE: true });
  t.after(() => Object.assign(CONFIG, original));
}

async function fixture(t) {
  const db = initDatabase(':memory:');
  seedDatabase(db);
  const auditSnapshot = () => {
    const { valid, total_events, head_hash } = verifyAuditChain(db);
    return { valid, total_events, head_hash };
  };
  const original = auditSnapshot();
  assert.equal(original.valid, true);
  const idempotencyStore = createApiMutationStore();
  let rotations = 0;
  const server = http.createServer((req, res) => handleApiRequest(req, res, {
    db, url: new URL(req.url, 'http://127.0.0.1'), idempotencyStore,
    rotateGeneration: () => ({ generation_id: 'fixture-' + (++rotations), history_preserved: true, mode: 'simulation' }),
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
  });
  function request(path, body, key) {
    const encoded = body === undefined ? null : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port: server.address().port, path,
        method: encoded === null ? 'GET' : 'POST',
        headers: encoded === null ? {} : {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(encoded),
          ...(key === undefined ? {} : { 'Idempotency-Key': key }),
        },
      }, res => {
        const parts = [];
        res.on('data', part => parts.push(part));
        res.on('end', () => {
          try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(parts)), headers: res.headers }); }
          catch (err) { reject(err); }
        });
      });
      req.on('error', reject);
      req.end(encoded);
    });
  }
  return { request, rotations: () => rotations, unchanged: () => assert.deepEqual(auditSnapshot(), original) };
}

test('guided demo explicitly opts into offline-only reset, preserves exact schema and replays keyed rotation', async t => {
  configure(t, 'none', marker);
  t.mock.method(globalThis, 'fetch', () => assert.fail('guided demo reset must not fetch'));
  const f = await fixture(t);
  for (const body of [
    { ...reset, offline_demo: false },
    { ...reset, offline_demo: 'true' },
    { ...reset, offline_demo: null },
    { ...guided, extra: true },
    { ...guided, actor_role: 'partner' },
    { actor_role: 'ops', offline_demo: true },
    { ...guided, confirmation: 'anything_else' },
  ]) {
    const reply = await f.request('/api/demo/reset', body);
    assert.equal(reply.status, 409);
    assert.equal(reply.body.error.code, 'RESET_REQUIRES_NEW_GENERATION');
  }
  assert.equal(f.rotations(), 0);
  const key = 'fixture-guided-demo-reset';
  const first = await f.request('/api/demo/reset', guided, key);
  const replay = await f.request('/api/demo/reset', guided, key);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { ok: true, data: { generation_id: 'fixture-1', history_preserved: true, mode: 'simulation' } });
  assert.deepEqual(replay.body, first.body);
  assert.equal(replay.headers['idempotency-replayed'], 'true');
  assert.equal(f.rotations(), 1);
  assert.equal((await f.request('/api/demo/reset', reset, key)).body.error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(f.rotations(), 1);
  assert.equal((await f.request('/api/demo/reset', reset)).status, 200);
  assert.equal(f.rotations(), 2);
  assert.equal(fetch.mock.callCount(), 0);
  f.unchanged();
});

test('guided demo refuses every effective external provider, including uppercase configuration, without rotating or fetching', async t => {
  configure(t, 'openai', marker);
  t.mock.method(globalThis, 'fetch', () => assert.fail('provider must not be called'));
  const f = await fixture(t);
  for (const provider of ['openai', 'OPENAI', 'gemini', 'GEMINI', 'ollama', 'OLLAMA']) {
    CONFIG.LLM_PROVIDER = provider;
    const health = await f.request('/api/health');
    assert.equal(health.body.data.engine, 'llm-' + provider.toLowerCase());
    const denied = await f.request('/api/demo/reset', guided, 'fixture-denied-' + provider);
    assert.equal(denied.status, 409);
    assert.equal(denied.body.error.code, 'DEMO_REQUIRES_OFFLINE');
    assert.equal(JSON.stringify(denied.body).includes(marker), false);
    assert.equal(JSON.stringify(health.body).includes(marker), false);
    assert.equal(f.rotations(), 0);
  }
  assert.equal(fetch.mock.callCount(), 0);
  f.unchanged();
});

test('provider selected without a key remains deterministic but cannot enable demo fixtures, without modifying runtime configuration', async t => {
  configure(t, 'openai');
  t.mock.method(globalThis, 'fetch', () => assert.fail('no-key configuration must not fetch'));
  const f = await fixture(t);
  assert.equal((await f.request('/api/health')).body.data.engine, 'deterministic-fallback');
  assert.equal((await f.request('/api/demo/reset', guided)).status, 409);
  assert.equal(f.rotations(), 0);
  assert.equal(CONFIG.LLM_PROVIDER, 'openai');
  assert.equal(CONFIG.OPENAI_API_KEY, '');
  assert.equal(fetch.mock.callCount(), 0);
  f.unchanged();
});
