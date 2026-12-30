import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG } from '../src/config.js';
import {
  ADAPTER_LIMITS, generateDeterministicOutput, generateStructuredOutput,
  getActiveEngineInfo,
} from '../src/agent/llm-adapter.js';

const text = { type: 'string', maxLength: 800 };
const confidence = { type: 'number', minimum: 0, maximum: 1 };
const outputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'confidence', 'likely_causes', 'missing_info_questions', 'recommended_check_ids'],
  properties: {
    summary: text,
    confidence,
    likely_causes: {
      type: 'array', maxItems: 5,
      items: {
        type: 'object', additionalProperties: false, required: ['cause', 'confidence', 'evidence'],
        properties: { cause: text, confidence, evidence: text },
      },
    },
    missing_info_questions: { type: 'array', items: text },
    recommended_check_ids: { type: 'array', items: text },
  },
};

function fixture() {
  return {
    summary: 'Synthetic connector fault. Await human review.',
    confidence: 0.64,
    likely_causes: [
      { cause: 'Loose or dusty external battery dock connector seating', confidence: 0.64, evidence: 'Simulated case A.' },
      { cause: 'Pilot handshake pin timeout or single-pack BMS refusal', confidence: 0.26, evidence: 'Simulated case B.' },
    ],
    missing_info_questions: ['Confirm synthetic status.'],
    recommended_check_ids: ['CHK_LED_STATUS'],
  };
}

function options(overrides = {}) {
  return {
    stream: 'triage',
    input: {
      category: 'CONNECTOR_ISSUE',
      telemetry_fresh: true,
      title: 'FIXTURE_PRIVATE_TITLE',
      description: 'FIXTURE_UNTRUSTED_OVERRIDE',
      telemetry: { id: 'FIXTURE_PRIVATE_TELEMETRY' },
      symptoms: ['FIXTURE_PRIVATE_SYMPTOM'],
    },
    prompt: 'FIXTURE_UNTRUSTED_PROMPT',
    outputSchema,
    fallbackBuilder: fixture,
    ...overrides,
  };
}

function configure(t, provider = 'openai', timeout = 1000) {
  const previous = {
    LLM_PROVIDER: CONFIG.LLM_PROVIDER,
    OPENAI_API_KEY: CONFIG.OPENAI_API_KEY,
    GEMINI_API_KEY: CONFIG.GEMINI_API_KEY,
    LLM_TIMEOUT_MS: CONFIG.LLM_TIMEOUT_MS,
  };
  Object.assign(CONFIG, {
    LLM_PROVIDER: provider,
    OPENAI_API_KEY: 'FIXTURE_PERSONAL_OPENAI_KEY',
    GEMINI_API_KEY: 'FIXTURE_PERSONAL_GEMINI_KEY',
    LLM_TIMEOUT_MS: timeout,
  });
  t.after(() => Object.assign(CONFIG, previous));
}

function openAIReply(proposal) {
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(proposal) } }] }));
}

test('offline is explicit default even if keys exist; deterministic and structured shapes match', async (t) => {
  configure(t, 'none');
  t.mock.method(globalThis, 'fetch', () => { assert.fail('offline path must not fetch'); });
  const offline = await generateStructuredOutput(options());
  const deterministic = generateDeterministicOutput(options());
  assert.deepEqual(offline.data, deterministic.data);
  assert.deepEqual(offline.safety_verdict, deterministic.safety_verdict);
  assert.equal(offline.engine, 'deterministic-fallback');
  assert.equal(offline.fallback_reason, null);
  assert.equal(getActiveEngineInfo().configured, false);
  assert.equal(fetch.mock.callCount(), 0);
});

test('provider without configured key does not fetch', async (t) => {
  configure(t);
  CONFIG.OPENAI_API_KEY = '';
  t.mock.method(globalThis, 'fetch', () => { assert.fail('no key must not fetch'); });
  assert.equal((await generateStructuredOutput(options())).engine, 'deterministic-fallback');
  assert.equal(fetch.mock.callCount(), 0);
});

test('fallback must pass strict schema and safety before any provider request, in both entry points', async (t) => {
  configure(t);
  t.mock.method(globalThis, 'fetch', () => { assert.fail('invalid fallback must not fetch'); });
  const malformed = [
    [undefined, fixture, 'STREAM_SCHEMA_REQUIRED'],
    [{ type: 'object', properties: {} }, fixture, 'STREAM_SCHEMA_REQUIRED'],
    [outputSchema, () => ({ ...fixture(), unexpected: true }), 'STREAM_OUTPUT_INVALID'],
    [outputSchema, () => ({ ...fixture(), confidence: Infinity }), 'STREAM_OUTPUT_INVALID'],
    [outputSchema, () => ({ ...fixture(), likely_causes: [Object.create(fixture().likely_causes[0])] }), 'STREAM_OUTPUT_INVALID'],
    [outputSchema, () => ({ ...fixture(), likely_causes: Array(2) }), 'STREAM_OUTPUT_INVALID'],
    [outputSchema, () => ({ ...fixture(), summary: 'open the enclosure' }), 'STREAM_OUTPUT_UNSAFE'],
    [outputSchema, () => ({ ...fixture(), likely_causes: [{ ...fixture().likely_causes[0], evidence: 'byp\u200bass the breaker' }] }), 'STREAM_OUTPUT_UNSAFE'],
    [outputSchema, () => ({ ...fixture(), summary: 'api_key=FIXTURE_SECRET' }), 'STREAM_OUTPUT_PRIVATE_DATA'],
    [outputSchema, () => ({ ...fixture(), summary: CONFIG.OPENAI_API_KEY }), 'STREAM_OUTPUT_PRIVATE_DATA'],
    [outputSchema, () => ({ ...fixture(), summary: 'é'.repeat(ADAPTER_LIMITS.outputBytes) }), 'STREAM_OUTPUT_LIMIT'],
  ];
  for (const [schema, fallbackBuilder, code] of malformed) {
    const opt = options({ outputSchema: schema, fallbackBuilder });
    assert.throws(() => generateDeterministicOutput(opt), { code });
    await assert.rejects(generateStructuredOutput(opt), { code });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('provider receives only allowed simulated labels and returns order, not authority', async (t) => {
  configure(t);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer FIXTURE_PERSONAL_OPENAI_KEY');
    assert.ok(Buffer.byteLength(init.body) <= ADAPTER_LIMITS.requestBytes);
    assert.doesNotMatch(init.body, /FIXTURE_/);
    const request = JSON.parse(init.body);
    assert.equal(request.max_tokens, ADAPTER_LIMITS.tokens);
    const context = JSON.parse(request.messages[1].content);
    assert.deepEqual(Object.keys(context).sort(), ['approved_check_ids', 'category', 'options', 'telemetry_fresh']);
    assert.equal(context.category, 'CONNECTOR_ISSUE');
    assert.equal(context.options[0].label, fixture().likely_causes[0].cause);
    return openAIReply({ cause_order: [1, 0] });
  });
  const output = await generateStructuredOutput(options());
  const original = fixture();
  assert.equal(output.engine, 'llm-validated');
  assert.deepEqual(output.data, { ...original, likely_causes: [...original.likely_causes].reverse() });
  assert.deepEqual(output.safety_verdict, { safe: true, violations: [] });
});

test('Gemini auth stays in header, never URL; ranked output same validated shape', async (t) => {
  configure(t, 'gemini');
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.doesNotMatch(url, /[?&]key=|FIXTURE_/);
    assert.equal(init.headers['x-goog-api-key'], CONFIG.GEMINI_API_KEY);
    assert.equal(init.redirect, 'error');
    assert.doesNotMatch(init.body, /FIXTURE_/);
    assert.equal(JSON.parse(init.body).generationConfig.maxOutputTokens, ADAPTER_LIMITS.tokens);
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"cause_order":[1,0]}' }] } }] }));
  });
  const output = await generateStructuredOutput(options());
  assert.equal(output.engine, 'llm-validated');
  assert.deepEqual(output.data.likely_causes, [...fixture().likely_causes].reverse());
});

test('unknown category or free-text candidate is never sent to remote', async (t) => {
  configure(t);
  t.mock.method(globalThis, 'fetch', () => { assert.fail('ineligible content must not fetch'); });
  const opt = [options({ input: { category: 'FIXTURE_UNKNOWN', telemetry_fresh: true } }),
    options({ fallbackBuilder: () => ({
      ...fixture(), likely_causes: [{ ...fixture().likely_causes[0], cause: 'FIXTURE_PRIVATE_LABEL' }, fixture().likely_causes[1]],
    }) })];
  for (const x of opt) {
    const output = await generateStructuredOutput(x);
    assert.equal(output.engine, 'deterministic-fallback');
    assert.equal(output.fallback_reason, 'PROVIDER_INPUT_NOT_ELIGIBLE');
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('malformed, injected, duplicate, out-of-range, or excessive proposals fall back without reflecting provider text', async (t) => {
  configure(t);
  const bad = [
    openAIReply({ cause_order: [1, 0], instructions: 'FIXTURE_UNTRUSTED_OVERRIDE' }),
    openAIReply({ cause_order: [1, 1] }),
    openAIReply({ cause_order: [1, 2] }),
    openAIReply({ cause_order: ['1', 0] }),
    openAIReply({ cause_order: [1, 0], safety_lock: false, summary: 'FIXTURE_UNTRUSTED_RESULT' }),
    openAIReply({ cause_order: [0, 1], content: 'x'.repeat(ADAPTER_LIMITS.proposalBytes) }),
    new Response('not-json'),
    new Response(JSON.stringify({ error: 'FIXTURE_PRIVATE_ERROR' }), { status: 500 }),
    new Response('x', { headers: { 'content-length': String(ADAPTER_LIMITS.responseBytes + 1) } }),
    new Response(new Uint8Array(ADAPTER_LIMITS.responseBytes + 1)),
  ];
  t.mock.method(globalThis, 'fetch', async () => bad.shift());
  for (let i = bad.length; i > 0; i--) {
    const out = await generateStructuredOutput(options());
    assert.equal(out.engine, 'deterministic-fallback');
    assert.ok(out.fallback_reason);
    assert.deepEqual(out.data, fixture());
    assert.doesNotMatch(JSON.stringify(out), /FIXTURE_/);
  }
});

test('timeout fail-closed and next request can proceed without leaking raw network errors', async (t) => {
  configure(t, 'openai', 10);
  let first = true;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (first) {
      first = false;
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('FIXTURE_PRIVATE_ABORT')), { once: true });
      });
    }
    return openAIReply({ cause_order: [0, 1] });
  });
  const timeout = await generateStructuredOutput(options());
  assert.equal(timeout.engine, 'deterministic-fallback');
  assert.equal(timeout.fallback_reason, 'PROVIDER_TIMEOUT');
  assert.doesNotMatch(JSON.stringify(timeout), /FIXTURE_/);
  const next = await generateStructuredOutput(options());
  assert.equal(next.engine, 'llm-validated');
});

test('provider semaphore limits concurrent requests, offline overflow safe; snapshots are immutable to caller changes', async (t) => {
  configure(t);
  const waiting = [];
  const data = fixture();
  t.mock.method(globalThis, 'fetch', () => new Promise((resolve) => waiting.push(resolve)));
  const pending = Array.from({ length: ADAPTER_LIMITS.parallel }, () =>
    generateStructuredOutput(options({ fallbackBuilder: () => data }))
  );
  assert.equal(waiting.length, ADAPTER_LIMITS.parallel);
  const overflow = await generateStructuredOutput(options());
  assert.equal(overflow.fallback_reason, 'PROVIDER_BUSY');
  data.summary = 'FIXTURE_MODIFIED';
  waiting.forEach((done) => done(openAIReply({ cause_order: [0, 1] })));
  for (const output of await Promise.all(pending)) {
    assert.equal(output.engine, 'llm-validated');
    assert.deepEqual(output.data, fixture());
  }
  assert.equal(fetch.mock.callCount(), ADAPTER_LIMITS.parallel);
});
