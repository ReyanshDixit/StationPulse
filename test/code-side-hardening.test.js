import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CONFIG } from '../src/config.js';
import { generateStructuredOutput } from '../src/agent/llm-adapter.js';
import { initDatabase, verifyAuditChain, closeDb, setDb } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { publishAuditAnchor } from '../src/db/anchor-hook.js';

const schema = {
  type: 'object', additionalProperties: false,
  required: ['summary', 'confidence', 'likely_causes', 'missing_info_questions', 'recommended_check_ids'],
  properties: {
    summary: { type: 'string', maxLength: 800 }, confidence: { type: 'number', minimum: 0, maximum: 1 },
    likely_causes: { type: 'array', maxItems: 5, items: { type: 'object', additionalProperties: false, required: ['cause', 'confidence', 'evidence'], properties: { cause: { type: 'string' }, confidence: { type: 'number' }, evidence: { type: 'string' } } } },
    missing_info_questions: { type: 'array', items: { type: 'string' } },
    recommended_check_ids: { type: 'array', items: { type: 'string' } },
  },
};
const fallback = () => ({
  summary: 'Synthetic connector fault. Await human review.', confidence: 0.64,
  likely_causes: [
    { cause: 'Loose or dusty external battery dock connector seating', confidence: 0.64, evidence: 'Simulated case A.' },
    { cause: 'Pilot handshake pin timeout or single-pack BMS refusal', confidence: 0.26, evidence: 'Simulated case B.' },
  ],
  missing_info_questions: ['Confirm synthetic status.'], recommended_check_ids: ['CHK_LED_STATUS'],
});
const options = () => ({
  stream: 'triage',
  input: { category: 'CONNECTOR_ISSUE', telemetry_fresh: true },
  outputSchema: schema, fallbackBuilder: fallback,
});

async function mockProvider(t, handler) {
  const server = http.createServer(handler);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('hosted provider path over real local HTTP: valid, malformed, oversized, timeout fall back', async t => {
  const previous = { LLM_PROVIDER: CONFIG.LLM_PROVIDER, OPENAI_API_KEY: CONFIG.OPENAI_API_KEY, LLM_TIMEOUT_MS: CONFIG.LLM_TIMEOUT_MS };
  Object.assign(CONFIG, { LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'test-key', LLM_TIMEOUT_MS: 300 });
  const realFetch = globalThis.fetch;
  t.after(() => { Object.assign(CONFIG, previous); globalThis.fetch = realFetch; });

  let mode = 'valid';
  const base = await mockProvider(t, (req, res) => {
    if (mode === 'slow') return setTimeout(() => res.end('{}'), 2000);
    res.setHeader('Content-Type', 'application/json');
    if (mode === 'valid') return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ cause_order: [1, 0] }) } }] }));
    if (mode === 'malformed') return res.end(JSON.stringify({ choices: [{ message: { content: 'not json' } }] }));
    if (mode === 'oversized') return res.end(JSON.stringify({ choices: [{ message: { content: 'x'.repeat(200000) } }] }));
    return res.end('{}');
  });
  globalThis.fetch = (url, init) => realFetch(String(url).replace('https://api.openai.com', base), init);

  const valid = await generateStructuredOutput(options());
  assert.equal(valid.engine, 'llm-validated');
  for (const next of ['malformed', 'oversized', 'slow']) {
    mode = next;
    const result = await generateStructuredOutput(options());
    assert.equal(result.engine, 'deterministic-fallback', next);
  }
});

test('custody anchor hook publishes head to mock anchor and verifies receipt', async t => {
  const db = initDatabase(':memory:'); seedDatabase(db);
  t.after(() => db.close());
  assert.deepEqual(await publishAuditAnchor(db, { url: '' }), { anchored: false, reason: 'anchor hook disabled' });
  const base = await mockProvider(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    const receipt = crypto.createHmac('sha256', 'anchor-test-secret').update(`${payload.head_hash}:${payload.total_events}`).digest('hex');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ receipt }));
  });
  const result = await publishAuditAnchor(db, { url: `${base}/anchor`, secret: 'anchor-test-secret' });
  assert.equal(result.anchored, true);
  assert.equal(result.head_hash, verifyAuditChain(db).head_hash);
});

test('chaos: graceful close checkpoints WAL and reopened database verifies', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-chaos-'));
  const dbPath = path.join(dir, 'pulse.db');
  const db = initDatabase(dbPath); seedDatabase(db); setDb(db);
  closeDb();
  const reopened = initDatabase(dbPath);
  t.after(() => reopened.close());
  assert.equal(verifyAuditChain(reopened).valid, true);
  assert.equal(reopened.prepare('SELECT count(*) AS n FROM incidents').get().n, 3);
});

test('chaos: query-only storage fails mutations closed without corrupting audit', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-readonly-'));
  const dbPath = path.join(dir, 'pulse.db');
  const db = initDatabase(dbPath); seedDatabase(db);
  db.exec('PRAGMA query_only=ON');
  t.after(() => db.close());
  assert.throws(() => db.prepare("UPDATE incidents SET title='x'").run());
  assert.equal(verifyAuditChain(db).valid, true);
});

test('anchor hook without secret makes zero POSTs', async t => {
  const db = initDatabase(':memory:'); seedDatabase(db);
  t.after(() => db.close());
  let posts = 0;
  await assert.rejects(() => publishAuditAnchor(db, {
    url: 'http://127.0.0.1:9/anchor', secret: '',
    fetchImpl: async () => { posts++; return new Response('{}'); },
  }), /secret/i);
  assert.equal(posts, 0);
});

test('query-only storage reports readiness not-ready over HTTP', async t => {
  const { createApp } = await import('../src/server/app.js');
  const db = initDatabase(':memory:'); seedDatabase(db);
  db.exec('PRAGMA query_only=ON');
  const server = http.createServer(createApp({ db }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); db.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/ready`);
  assert.equal(response.status, 503);
});
