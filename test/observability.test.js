import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { CONFIG } from '../src/config.js';
import { generateStructuredOutput } from '../src/agent/llm-adapter.js';
import { initDatabase } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { getMetrics } from '../src/services/metrics-service.js';
import { createApp } from '../src/server/app.js';

const schema = {
  type: 'object', additionalProperties: false,
  required: ['summary', 'confidence', 'likely_causes', 'missing_info_questions', 'recommended_check_ids'],
  properties: {
    summary: { type: 'string', maxLength: 800 },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    likely_causes: { type: 'array', maxItems: 5, items: { type: 'object', additionalProperties: false, required: ['cause', 'confidence', 'evidence'], properties: { cause: { type: 'string' }, confidence: { type: 'number' }, evidence: { type: 'string' } } } },
    missing_info_questions: { type: 'array', items: { type: 'string' } },
    recommended_check_ids: { type: 'array', items: { type: 'string' } },
  },
};
const fallback = () => ({
  summary: 'Synthetic connector fault. Await human review.', confidence: 0.64,
  likely_causes: [{ cause: 'Loose connector', confidence: 0.64, evidence: 'Simulated.' }],
  missing_info_questions: ['Confirm synthetic status.'], recommended_check_ids: ['CHK_LED_STATUS'],
});

test('adapter failure emits one structured event, never suppresses fallback', async t => {
  const old = { provider: CONFIG.LLM_PROVIDER, key: CONFIG.OPENAI_API_KEY };
  CONFIG.LLM_PROVIDER = 'openai';
  CONFIG.OPENAI_API_KEY = 'sk-fixture-not-real';
  t.after(() => { CONFIG.LLM_PROVIDER = old.provider; CONFIG.OPENAI_API_KEY = old.key; });
  t.mock.method(globalThis, 'fetch', async () => new Response('provider secret text', { status: 500 }));
  const lines = [];
  const result = await generateStructuredOutput({
    stream: 'triage', input: { category: 'CONNECTOR_ISSUE', telemetry_fresh: true },
    outputSchema: schema, fallbackBuilder: fallback,
    requestId: 'req-obs-1', logger: line => lines.push(line),
  });
  assert.equal(result.engine, 'deterministic-fallback');
  assert.ok(result.fallback_reason);
  assert.equal(lines.length, 1);
  const event = JSON.parse(lines[0]);
  assert.equal(event.event, 'adapter_failure');
  assert.equal(event.provider, 'openai');
  assert.equal(event.request_id, 'req-obs-1');
  assert.equal(event.reason, result.fallback_reason);
  assert.ok(!lines[0].includes('secret'));
  const thrown = await generateStructuredOutput({
    stream: 'triage', input: { category: 'CONNECTOR_ISSUE', telemetry_fresh: true },
    outputSchema: schema, fallbackBuilder: fallback,
    logger: () => { throw new Error('logger down'); },
  });
  assert.equal(thrown.engine, 'deterministic-fallback');
});

test('metrics aggregate tools, fallbacks, gates, freshness, handoffs without identifiers', t => {
  const db = initDatabase(':memory:');
  seedDatabase(db);
  t.after(() => db.close());
  const metrics = getMetrics(db);
  assert.equal(metrics.window, 'all_time');
  assert.ok(Array.isArray(metrics.tools));
  assert.equal(metrics.handoffs.excludes_seed, true);
  assert.equal(metrics.excludes_seed, true);
  assert.deepEqual(metrics.tools, []);
  assert.equal(metrics.tool_latency_p95_ms, null);
  assert.deepEqual(metrics.adapter.engines, []);
  assert.deepEqual(metrics.gate_rejections, []);
  assert.equal(metrics.verification_freshness.fresh + metrics.verification_freshness.stale, 0);
  const text = JSON.stringify(metrics);
  assert.ok(!text.includes('inc_seed'));
  assert.ok(!text.includes('ho_seed'));
});

test('metrics endpoint serves simulation and rejects query params', async t => {
  const db = initDatabase(':memory:');
  seedDatabase(db);
  const server = http.createServer(createApp({ db, logger: () => {} }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(r => server.close(r)); db.close(); });
  const { port } = server.address();
  const ok = await fetch(`http://127.0.0.1:${port}/api/metrics`);
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.data.window, 'all_time');
  const bad = await fetch(`http://127.0.0.1:${port}/api/metrics?window=day`);
  assert.equal(bad.status, 400);
});

test('incident creation threads request ID into triage tool records', async t => {
  const db = initDatabase(':memory:');
  seedDatabase(db);
  const server = http.createServer(createApp({ db, logger: () => {} }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(r => server.close(r)); db.close(); });
  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}/api/incidents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}`, 'X-StationPulse-Actor': 'operator', 'Idempotency-Key': 'obs-create-1' },
    body: JSON.stringify({
      station_id: 'STN-NCR-01', affected_bay_ids: ['B4'], category: 'CONNECTOR_ISSUE',
      title: 'Connector fault observed', description: 'Synthetic report for observability test.',
      symptoms: ['connector loose'], reporter_role: 'partner', reporter_name: 'Fixture Partner',
    }),
  });
  assert.equal(res.status, 201);
  const requestId = res.headers.get('x-request-id');
  assert.ok(requestId);
  const rows = db.prepare('SELECT request_id FROM tool_invocations WHERE request_id IS NOT NULL').all();
  assert.ok(rows.length > 0);
  assert.ok(rows.every(row => row.request_id === requestId));
  const run = db.prepare("SELECT structured_output_json FROM agent_runs WHERE stream='triage' ORDER BY rowid DESC LIMIT 1").get();
  assert.equal(JSON.parse(run.structured_output_json).request_id, requestId);
});
