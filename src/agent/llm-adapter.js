import { CONFIG } from '../config.js';
import { FAULT_CATEGORIES, validateSchema } from '../shared/schemas.js';
import { APPROVED_CHECK_MAP } from '../shared/catalog.js';
import { validateAgentTextSafety } from '../domain/safety-gate.js';

export const ADAPTER_LIMITS = Object.freeze({
  outputBytes: 16 * 1024,
  requestBytes: 4 * 1024,
  responseBytes: 32 * 1024,
  proposalBytes: 1024,
  depth: 16,
  nodes: 2048,
  tokens: 256,
  parallel: 2,
  timeoutCeilingMs: 15000,
});

const CAUSE_LABELS = new Set([
  'Thermal stress or blocked airflow causing pack/charger overheating',
  'Degraded cooling fan or internal junction overheating',
  'Utility grid outage or tripped station main MCB/RCCB',
  'Upstream distribution phase imbalance or loose supply feed',
  'Loose or dusty external battery dock connector seating',
  'Pilot handshake pin timeout or single-pack BMS refusal',
  'Faulty single battery pack BMS rejecting charge cycle',
  'Charger CC/CV regulator droop or bay relay fault',
  '4G/LTE gateway signal loss or temporary SIM outage',
  'Router power supply drop on telemetry rail',
  'Single-bay charger fault or external connector interlock issue',
  'Internal charger power stage failure requiring technician swap',
]);

const PRIVATE_TEXT = /(?:\b(?:gh[pousr]_[A-Za-z0-9]{25,}|github_pat_[A-Za-z0-9_]{35,}|sk-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{30,})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~-]{12,}|\b(?:api[_ -]?key|password|authorization|access[_ -]?token|secret)\s*[:=]\s*\S+)/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const REASONS = new Set([
  'PROVIDER_BUSY', 'PROVIDER_TIMEOUT', 'PROVIDER_HTTP_ERROR',
  'PROVIDER_RESPONSE_INVALID', 'PROVIDER_RESPONSE_TOO_LARGE',
  'PROVIDER_REQUEST_TOO_LARGE', 'PROVIDER_PROPOSAL_INVALID',
  'PROVIDER_INPUT_NOT_ELIGIBLE', 'PROVIDER_REQUEST_FAILED',
]);
let inFlight = 0;

function adapterError(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

function getConfiguredProvider() {
  const provider = String(CONFIG.LLM_PROVIDER || 'none').toLowerCase();
  if (provider === 'openai' && CONFIG.OPENAI_API_KEY) return 'openai';
  if (provider === 'gemini' && CONFIG.GEMINI_API_KEY) return 'gemini';
  return 'none';
}

export function getActiveEngineInfo() {
  const provider = getConfiguredProvider();
  return {
    provider,
    configured: provider !== 'none',
    engine: provider === 'none' ? 'deterministic-fallback' : 'llm-validated',
  };
}

function byteLength(text) {
  return Buffer.byteLength(text, 'utf8');
}

function checkedData(value) {
  let nodes = 0;
  let textBytes = 0;
  const texts = [];
  const ancestry = new Set();
  function visit(item, depth) {
    if (++nodes > ADAPTER_LIMITS.nodes || depth > ADAPTER_LIMITS.depth) {
      throw adapterError('STREAM_OUTPUT_LIMIT');
    }
    if (typeof item === 'string') {
      textBytes += byteLength(item);
      if (textBytes > ADAPTER_LIMITS.outputBytes) throw adapterError('STREAM_OUTPUT_LIMIT');
      texts.push(item);
      return;
    }
    if (item === null || typeof item === 'boolean' || Number.isFinite(item)) return;
    if (!item || typeof item !== 'object' || ancestry.has(item)) {
      throw adapterError('STREAM_OUTPUT_INVALID');
    }
    const arr = Array.isArray(item);
    const proto = Object.getPrototypeOf(item);
    if (arr ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
      throw adapterError('STREAM_OUTPUT_INVALID');
    }
    ancestry.add(item);
    const keys = Reflect.ownKeys(item);
    if (arr && (item.length > ADAPTER_LIMITS.nodes || keys.length !== item.length + 1)) {
      throw adapterError('STREAM_OUTPUT_INVALID');
    }
    for (const key of keys) {
      if (arr && key === 'length') continue;
      if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key) ||
        (arr && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= item.length))) {
        throw adapterError('STREAM_OUTPUT_INVALID');
      }
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
        throw adapterError('STREAM_OUTPUT_INVALID');
      }
      visit(descriptor.value, depth + 1);
    }
    ancestry.delete(item);
  }
  visit(value, 0);
  const json = JSON.stringify(value);
  if (byteLength(json) > ADAPTER_LIMITS.outputBytes) {
    throw adapterError('STREAM_OUTPUT_LIMIT');
  }
  return { texts, json };
}

function assertStrictSchema(schema) {
  if (!schema || typeof schema !== 'object' ||
    !['object', 'array', 'number', 'integer', 'boolean', 'string'].includes(schema.type)) {
    throw adapterError('STREAM_SCHEMA_REQUIRED');
  }
  if (schema.type === 'object') {
    if (schema.additionalProperties !== false || !schema.properties) {
      throw adapterError('STREAM_SCHEMA_REQUIRED');
    }
    Object.values(schema.properties).forEach(assertStrictSchema);
  } else if (schema.type === 'array') {
    assertStrictSchema(schema.items);
  }
}

function validateOutput(schema, value) {
  assertStrictSchema(schema);
  const { texts, json } = checkedData(value);
  if (!validateSchema(schema, value, 'stream.output').ok) {
    throw adapterError('STREAM_OUTPUT_INVALID');
  }
  const normalized = texts.map((s) => s.normalize('NFKC').replace(/\p{Cf}/gu, ''));
  for (const text of [...normalized, normalized.join(' ')]) {
    if (PRIVATE_TEXT.test(text) || [CONFIG.OPENAI_API_KEY, CONFIG.GEMINI_API_KEY].some(
      (key) => typeof key === 'string' && key.length >= 8 && text.includes(key)
    )) throw adapterError('STREAM_OUTPUT_PRIVATE_DATA');
    if (!validateAgentTextSafety(text).safe) throw adapterError('STREAM_OUTPUT_UNSAFE');
  }
  return { data: JSON.parse(json), safety: { safe: true, violations: [] } };
}

function buildRankInput(stream, input, data) {
  if (stream !== 'triage' || !FAULT_CATEGORIES.includes(input?.category) ||
    typeof input.telemetry_fresh !== 'boolean' || !Array.isArray(data.likely_causes) ||
    data.likely_causes.length < 2 || data.likely_causes.length > 5 ||
    !data.likely_causes.every((c) => CAUSE_LABELS.has(c.cause))) {
    throw adapterError('PROVIDER_INPUT_NOT_ELIGIBLE');
  }
  const allowed = data.recommended_check_ids.filter((id) =>
    Object.hasOwn(APPROVED_CHECK_MAP, id) && APPROVED_CHECK_MAP[id].categories.includes(input.category)
  );
  return {
    category: input.category,
    telemetry_fresh: input.telemetry_fresh,
    options: data.likely_causes.map((c, index) => ({ index, label: c.cause })),
    approved_check_ids: allowed,
  };
}

function applyRankProposal(data, proposal) {
  const count = data.likely_causes.length;
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['cause_order'],
    properties: {
      cause_order: {
        type: 'array', minItems: count, maxItems: count,
        items: { type: 'integer', minimum: 0, maximum: count - 1 },
      },
    },
  };
  checkedData(proposal);
  if (!validateSchema(schema, proposal).ok || new Set(proposal.cause_order).size !== count) {
    throw adapterError('PROVIDER_PROPOSAL_INVALID');
  }
  return { ...data, likely_causes: proposal.cause_order.map((index) => data.likely_causes[index]) };
}

async function readBoundedResponse(response, signal) {
  if (!response.ok) throw adapterError('PROVIDER_HTTP_ERROR');
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > ADAPTER_LIMITS.responseBytes) {
    response.body?.cancel().catch(() => {});
    throw adapterError('PROVIDER_RESPONSE_TOO_LARGE');
  }
  const reader = response.body?.getReader();
  if (!reader) throw adapterError('PROVIDER_RESPONSE_INVALID');
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      if (signal.aborted) throw adapterError('PROVIDER_TIMEOUT');
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > ADAPTER_LIMITS.responseBytes) {
        cancel();
        throw adapterError('PROVIDER_RESPONSE_TOO_LARGE');
      }
      chunks.push(Buffer.from(value));
    }
    if (signal.aborted) throw adapterError('PROVIDER_TIMEOUT');
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    } catch {
      throw adapterError('PROVIDER_RESPONSE_INVALID');
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

async function callExternalProvider(provider, rankInput) {
  if (inFlight >= ADAPTER_LIMITS.parallel) throw adapterError('PROVIDER_BUSY');
  const instructions = 'Rank only the provided simulated diagnostic options. Return JSON {"cause_order":[indexes]}, a permutation of all indexes. Do not generate instructions, explanations, commands, or new values.';
  const payload = JSON.stringify(rankInput);
  let url;
  let headers;
  let body;
  if (provider === 'openai') {
    url = 'https://api.openai.com/v1/chat/completions';
    headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${CONFIG.OPENAI_API_KEY}` };
    body = JSON.stringify({
      model: 'gpt-4o-mini',
      response_format: { type: 'json_object' },
      temperature: 0.1,
      max_tokens: ADAPTER_LIMITS.tokens,
      messages: [{ role: 'system', content: instructions }, { role: 'user', content: payload }],
    });
  } else {
    url = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent';
    headers = { 'Content-Type': 'application/json', 'x-goog-api-key': CONFIG.GEMINI_API_KEY };
    body = JSON.stringify({
      systemInstruction: { parts: [{ text: instructions }] },
      generationConfig: { responseMimeType: 'application/json', temperature: 0.1, maxOutputTokens: ADAPTER_LIMITS.tokens },
      contents: [{ role: 'user', parts: [{ text: payload }] }],
    });
  }
  if (byteLength(body) > ADAPTER_LIMITS.requestBytes) {
    throw adapterError('PROVIDER_REQUEST_TOO_LARGE');
  }
  const controller = new AbortController();
  const timeout = Math.min(CONFIG.LLM_TIMEOUT_MS, ADAPTER_LIMITS.timeoutCeilingMs);
  let timer;
  inFlight++;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(adapterError('PROVIDER_TIMEOUT'));
      }, timeout);
    });
    const request = async () => {
      const response = await fetch(url, {
        method: 'POST', headers, body, signal: controller.signal, redirect: 'error',
      });
      const json = await readBoundedResponse(response, controller.signal);
      const raw = provider === 'openai'
        ? json?.choices?.[0]?.message?.content
        : json?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (typeof raw !== 'string' || byteLength(raw) > ADAPTER_LIMITS.proposalBytes) {
        throw adapterError('PROVIDER_PROPOSAL_INVALID');
      }
      try { return JSON.parse(raw); } catch { throw adapterError('PROVIDER_PROPOSAL_INVALID'); }
    };
    return await Promise.race([request(), deadline]);
  } finally {
    clearTimeout(timer);
    controller.abort();
    inFlight--;
  }
}

function result(engine, data, safety, startMs, fallbackReason = null) {
  return {
    engine,
    data,
    fallback_reason: fallbackReason,
    safety_verdict: safety,
    duration_ms: Date.now() - startMs,
  };
}

export async function generateStructuredOutput({
  stream, input = {}, fallbackBuilder, outputSchema,
}) {
  const startMs = Date.now();
  const { data, safety } = validateOutput(outputSchema, fallbackBuilder(input));
  const provider = getConfiguredProvider();
  if (provider === 'none') return result('deterministic-fallback', data, safety, startMs);
  try {
    const rankInput = buildRankInput(stream, input, data);
    const proposal = await callExternalProvider(provider, rankInput);
    const ranked = applyRankProposal(data, proposal);
    const validated = validateOutput(outputSchema, ranked);
    return result('llm-validated', validated.data, validated.safety, startMs);
  } catch (err) {
    const reason = REASONS.has(err?.code) ? err.code : 'PROVIDER_REQUEST_FAILED';
    return result('deterministic-fallback', data, safety, startMs, reason);
  }
}

export function generateDeterministicOutput({ input = {}, fallbackBuilder, outputSchema }) {
  const startMs = Date.now();
  const { data, safety } = validateOutput(outputSchema, fallbackBuilder(input));
  return result('deterministic-fallback', data, safety, startMs);
}
