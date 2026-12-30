import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { api, ApiError } from '../public/js/api.js';
import { escapeHtml, freshnessBadge, formatRelativeTime } from '../public/js/components.js';

const originalFetch = globalThis.fetch;
const response = (data, status = 200) => new Response(JSON.stringify({ ok: status < 400, ...(status < 400 ? { data } : { error: { code: 'FIXTURE_ERROR', message: 'Blocked fixture' } }) }), { status, headers: { 'Content-Type': 'application/json' } });

test('browser POST coalesces pending retries and supplies a valid idempotency key', async t => {
  t.after(() => { globalThis.fetch = originalFetch; });
  let finish;
  const calls = [];
  globalThis.fetch = (path, opts) => { calls.push({ path, opts }); return new Promise(resolve => { finish = resolve; }); };
  const a = api.submitInfo('FIXTURE_A', { actor_role: 'partner', answers: { note: 'synthetic' } });
  const b = api.submitInfo('FIXTURE_A', { answers: { note: 'synthetic' }, actor_role: 'partner' });
  assert.equal(a, b);
  assert.equal(calls.length, 1);
  assert.match(calls[0].opts.headers['Idempotency-Key'], /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  finish(response({ saved: true }));
  assert.deepEqual(await a, { saved: true });
  assert.deepEqual(await b, { saved: true });
});

test('uncertain network outcome retries the same key rather than repeating a fresh write', async t => {
  t.after(() => { globalThis.fetch = originalFetch; });
  const keys = [];
  globalThis.fetch = async (_path, opts) => { keys.push(opts.headers['Idempotency-Key']); if (keys.length === 1) throw new Error('synthetic network interruption'); return response({ saved: true }); };
  await assert.rejects(api.closeIncident('FIXTURE_B', { actor_role: 'ops' }), error => error instanceof ApiError && error.code === 'NETWORK_ERROR');
  assert.deepEqual(await api.closeIncident('FIXTURE_B', { actor_role: 'ops' }), { saved: true });
  assert.equal(keys[0], keys[1]);
  await api.closeIncident('FIXTURE_B', { actor_role: 'ops' });
  assert.notEqual(keys[1], keys[2]);
});

test('uncertain write retains its original key through pre-store rate and capacity errors', async t => {
  t.after(() => { globalThis.fetch = originalFetch; });
  const keys = [];
  const transients = ['RATE_LIMITED', 'API_BUSY', 'MUTATION_BUSY', 'IDEMPOTENCY_CAPACITY'];
  globalThis.fetch = async (_path, opts) => {
    keys.push(opts.headers['Idempotency-Key']);
    if (keys.length === 1) throw new Error('synthetic lost write response');
    const code = transients[keys.length - 2];
    if (code) return new Response(JSON.stringify({ ok: false, error: { code, message: 'Retry later' } }), { status: code === 'API_BUSY' ? 503 : 429 });
    return response({ replayed: true });
  };
  const action = () => api.closeIncident('FIXTURE_TRANSIENT', { actor_role: 'ops' });
  await assert.rejects(action(), error => error.code === 'NETWORK_ERROR');
  for (const code of transients) await assert.rejects(action(), error => error.code === code);
  assert.deepEqual(await action(), { replayed: true });
  assert.equal(keys.length, 6);
  assert.equal(new Set(keys).size, 1);
});

test('unavailable replay result tombstone requires inspection and never sends a fresh key', async t => {
  t.after(() => { globalThis.fetch = originalFetch; });
  const keys = [];
  globalThis.fetch = async (_path, opts) => {
    keys.push(opts.headers['Idempotency-Key']);
    return new Response(JSON.stringify({ ok: false, error: { code: 'IDEMPOTENCY_RESULT_UNAVAILABLE', message: 'Inspect current state' } }), { status: 503 });
  };
  const action = () => api.closeIncident('FIXTURE_TOMBSTONE', { actor_role: 'ops' });
  await assert.rejects(action(), error => error.code === 'IDEMPOTENCY_RESULT_UNAVAILABLE');
  await assert.rejects(action(), error => error.code === 'WRITE_OUTCOME_UNCERTAIN' && /inspect/i.test(error.message));
  await assert.rejects(action(), error => error.code === 'WRITE_OUTCOME_UNCERTAIN');
  assert.equal(keys.length, 1);
});

test('readiness is read-only; deliberate new simulation request includes Ops confirmation and replay key', async t => {
  t.after(() => { globalThis.fetch = originalFetch; });
  const calls = [];
  globalThis.fetch = async (path, opts) => { calls.push({ path, opts }); return response({ ready: true }); };
  await api.getReady();
  await api.resetDemo();
  assert.equal(calls[0].path, '/api/ready');
  assert.equal(calls[0].opts.method, 'GET');
  assert.equal(calls[0].opts.headers['Idempotency-Key'], undefined);
  assert.equal(calls[1].path, '/api/demo/reset');
  assert.deepEqual(JSON.parse(calls[1].opts.body), { actor_role: 'ops', confirmation: 'CREATE_NEW_SIMULATION' });
  assert.ok(calls[1].opts.headers['Idempotency-Key']);
});

test('malformed API responses fail closed and errors do not become success', async t => {
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => response({}, 409);
  await assert.rejects(api.getReady(), error => error.status === 409 && error.code === 'FIXTURE_ERROR');
  globalThis.fetch = async () => new Response('{"data":{"ready":true}}', { status: 200 });
  await assert.rejects(api.getReady(), error => error.code === 'INVALID_RESPONSE');
});

test('shell uses local licensed font, same-origin assets, accessible landmarks and status', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const font = fs.readFileSync(new URL('../public/fonts/dm-sans.woff2', import.meta.url));
  const license = fs.readFileSync(new URL('../public/fonts/OFL-DM-Sans.txt', import.meta.url), 'utf8');
  assert.equal(font.subarray(0, 4).toString(), 'wOF2');
  assert.match(license, /SIL Open Font License/);
  assert.doesNotMatch(html, /(?:src|href)=["']https?:\/\//i);
  assert.doesNotMatch(css, /url\(["']?https?:\/\//i);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /border-radius: 28px/);
  assert.match(html, /id="skip-to-main"/);
  assert.match(html, /<main id="app-view"/);
  assert.match(html, /role="status"/);
});

test('shared values escape markup and future timestamps do not masquerade as fresh', () => {
  assert.equal(escapeHtml('<script>"&'), '&lt;script&gt;&quot;&amp;');
  assert.match(freshnessBadge(false, 20, '<img>'), /&lt;img&gt;/);
  assert.equal(formatRelativeTime(new Date(Date.now() + 600_000).toISOString()), 'future timestamp');
});
