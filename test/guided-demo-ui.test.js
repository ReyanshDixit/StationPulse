import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { api } from '../public/js/api.js';
import { confirmedDemoRotation, guidedDemoStatus, demoDestination, renderDemoWalkthrough, DEMO_SCENARIOS } from '../public/js/demo-guide.js';

const chain = { valid: true, hash_valid: true, semantic_history: { valid: true } };
const health = { status: 'ok', mode: 'simulation', engine: 'deterministic-fallback', demo_mode: true, audit_chain: chain };

test('guided demo fails closed unless the local offline engine and both audit checks are verified', () => {
  assert.equal(guidedDemoStatus(health), 'ready');
  for (const engine of ['llm-openai', 'llm-gemini', '', undefined]) {
    assert.equal(guidedDemoStatus({ ...health, engine }), 'provider');
  }
  assert.equal(guidedDemoStatus({ ...health, demo_mode: false }), 'provider');
  assert.equal(guidedDemoStatus(null), 'unavailable');
  assert.equal(guidedDemoStatus({ ...health, mode: 'live' }), 'unavailable');
  assert.equal(guidedDemoStatus({ ...health, status: 'error' }), 'unavailable');
  for (const audit_chain of [{ valid: true }, { ...chain, hash_valid: false }, { ...chain, semantic_history: { valid: false } }]) {
    assert.equal(guidedDemoStatus({ ...health, audit_chain }), 'blocked');
  }
});

test('a new generation is not claimed verified without independent server evidence of preservation and both audit checks', () => {
  const result = { mode: 'simulation', generation_id: 'stationpulse-generation-fixture', history_preserved: true, audit_chain: chain };
  assert.equal(confirmedDemoRotation(result), true);
  for (const value of [null, { ...result, history_preserved: false }, { ...result, history_preserved: 'true' }, { ...result, generation_id: '' }, { ...result, generation_id: 123 }, { ...result, mode: 'live' }, { ...result, audit_chain: { valid: true } }]) {
    assert.equal(Boolean(confirmedDemoRotation(value)), false);
  }
});

test('guide covers each deterministic seed scenario and provides only known destination buttons initially disabled', () => {
  const source = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(source, /id="guided-demo-btn"[^>]*aria-haspopup="dialog"/);
  assert.match(source, /Demo mode/);
  const html = renderDemoWalkthrough();
  assert.deepEqual(DEMO_SCENARIOS.map(s => s.code), ['INC-1001', 'INC-1002', 'INC-1003']);
  for (const fragment of ['GUIDED_CHECKS','ESCALATED','IN_REPAIR','seven closure predicates','No external dispatch','Duplicate of INC-1001','Driver','test -e .env || test -L .env || (umask 077; cp -n .env.example .env)','chmod 600 .env','npm run config:check','npm run start:configured','npm run demo:configured','does not certify production']) {
    assert.ok(html.includes(fragment), fragment);
  }
  assert.match(html, /<section class="demo-proof" aria-labelledby="demo-proof-title">/);
  assert.match(html, /<h3 id="demo-proof-title">Judge proof map: read recovery in this order<\/h3>/);
  for (const heading of ['Evidence', 'Next safe action', 'Hazard / escalation', 'Human approval', 'Audit proof']) {
    assert.ok(html.includes(`<h4>${heading}</h4>`), heading);
  }
  assert.equal([...html.matchAll(/<strong>Look for:<\/strong>/g)].length, 5);
  assert.equal([...html.matchAll(/<strong>Does not prove:<\/strong>/g)].length, 5);
  assert.equal([...html.matchAll(/<strong>Proof to inspect:<\/strong>/g)].length, 3);
  for (const fragment of ['exact latest eligible verification', 'hash integrity and semantic-history replay', 'does not approve, assign, close or restore anything']) {
    assert.ok(html.includes(fragment), fragment);
  }
  const css = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.demo-proof__list \{[^}]*repeat\(auto-fit, minmax\(min\(220px, 100%\), 1fr\)\)/);
  assert.match(css, /\.demo-walkthrough \.btn \{ min-height: 44px; \}/);
  assert.match(css, /@media \(forced-colors: active\) \{[^}]*\.demo-proof__item/);
  const buttons = [...html.matchAll(/data-demo-destination="(\d+)" disabled/g)];
  assert.equal(buttons.length, 14);
  assert.deepEqual(demoDestination('1'), { role: 'partner', station: 'STN-NCR-01' });
  assert.deepEqual(demoDestination('4'), { role: 'partner', station: 'STN-NCR-02' });
  assert.deepEqual(demoDestination('9'), { role: 'tech', incident: 'inc_seed_1003' });
  for (const [_, index] of buttons) assert.ok(['ops','partner','tech','driver'].includes(demoDestination(index).role));
  for (const index of ['', null, '-1', '14', 'a', '1.2', 'https://example.invalid']) assert.equal(demoDestination(index), null);
  assert.doesNotMatch(html, /<input|<form|<script/);
});

test('guided launch requires separate explicit offline request and standard reset stays compatible', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, opts) => {
    calls.push({ path, opts });
    return new Response(JSON.stringify({ ok: true, data: opts.method === 'GET' ? health : { history_preserved: true } }));
  });
  await api.getHealth();
  await api.startGuidedDemo();
  await api.resetDemo();
  assert.equal(calls[0].opts.method, 'GET');
  assert.equal(calls[0].path, '/api/health');
  assert.equal(calls[0].opts.headers['Idempotency-Key'], undefined);
  assert.equal(calls[1].path, '/api/demo/reset');
  assert.deepEqual(JSON.parse(calls[1].opts.body), { actor_role: 'ops', confirmation: 'CREATE_NEW_SIMULATION', offline_demo: true });
  assert.ok(calls[1].opts.headers['Idempotency-Key']);
  assert.deepEqual(JSON.parse(calls[2].opts.body), { actor_role: 'ops', confirmation: 'CREATE_NEW_SIMULATION' });
  assert.notEqual(calls[1].opts.headers['Idempotency-Key'], calls[2].opts.headers['Idempotency-Key']);
});
