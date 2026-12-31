import { CONFIG, getConfiguredProvider } from '../config.js';
import { FAULT_CATEGORIES, validateSchema } from '../shared/schemas.js';
import { APPROVED_CHECK_MAP } from '../shared/catalog.js';
import { validateAgentTextSafety } from '../domain/safety-gate.js';

export const LOCAL_RECOVERY_MODEL = 'qwen3:0.6b';
export const LOCAL_RECOVERY_TOOLS = Object.freeze(['read_station_telemetry', 'get_approved_checks', 'find_driver_alternatives']);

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
  // Adaptive local advisory caps: at most three model calls (select, decide,
  // finalize) and two distinct read-only evidence tools, all inside the one
  // shared deadline and the existing per-request byte/token bounds.
  localModelCalls: 3,
  localEvidenceTools: 2,
  localTokensPerCall: 96,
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
  'PROVIDER_INPUT_NOT_ELIGIBLE', 'PROVIDER_REQUEST_FAILED', 'PROVIDER_EVIDENCE_UNAVAILABLE',
]);
let inFlight = 0;

function adapterError(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

export function getActiveEngineInfo() {
  const provider = getConfiguredProvider();
  return {
    provider,
    configured: provider !== 'none',
    engine: provider === 'none' ? 'deterministic-fallback' : provider === 'ollama' ? 'llm-ollama-advisory' : 'llm-validated',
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

const strictObject = properties => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const indexSchema = count => ({ type: 'integer', minimum: 0, maximum: count - 1 });

function validateProposal(schema, proposal) {
  checkedData(proposal);
  if (!validateSchema(schema, proposal).ok) throw adapterError('PROVIDER_PROPOSAL_INVALID');
  return proposal;
}

function validateLocalEvidence(tool, observed, rankInput) {
  if (!observed || !/^ti_[0-9a-f]{12}$/.test(observed.invocation_id)) {
    throw adapterError('PROVIDER_EVIDENCE_UNAVAILABLE');
  }
  const finite = { type: 'number' };
  const count = { type: 'integer', minimum: 0 };
  const schemas = {
    read_station_telemetry: strictObject({
      fresh: { type: 'boolean', const: true }, mains_v: finite, output_v: finite,
      current_a: finite, temp_c: finite, error_present: { type: 'boolean' },
    }),
    get_approved_checks: strictObject({
      check_ids: { type: 'array', minItems: 1, maxItems: rankInput.approved_check_ids.length, items: { type: 'string', enum: rankInput.approved_check_ids } },
    }),
    find_driver_alternatives: strictObject({
      fresh_eligible_count: count, ready_packs: count,
      eta_minutes: { ...count, nullable: true },
    }),
  };
  const { json } = checkedData(observed.evidence);
  if (!validateSchema(schemas[tool], observed.evidence).ok) throw adapterError('PROVIDER_EVIDENCE_UNAVAILABLE');
  return JSON.parse(json);
}

async function askLocalModel(instructions, data, schema, signal, alternateSchema = null) {
  const body = JSON.stringify({
    model: LOCAL_RECOVERY_MODEL,
    stream: false,
    think: false,
    format: schema,
    options: { temperature: 0, num_predict: ADAPTER_LIMITS.localTokensPerCall, num_ctx: 1536 },
    keep_alive: '60s',
    messages: [{ role: 'system', content: instructions }, { role: 'user', content: JSON.stringify(data) }],
  });
  if (byteLength(body) > ADAPTER_LIMITS.requestBytes) throw adapterError('PROVIDER_REQUEST_TOO_LARGE');
  const response = await fetch('http://127.0.0.1:11434/api/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal, redirect: 'error',
  });
  const json = await readBoundedResponse(response, signal);
  const raw = json?.message?.content;
  if (json?.model !== LOCAL_RECOVERY_MODEL || json?.done !== true || json?.message?.role !== 'assistant' ||
      typeof raw !== 'string' || byteLength(raw) > ADAPTER_LIMITS.proposalBytes) {
    throw adapterError('PROVIDER_PROPOSAL_INVALID');
  }
  let proposal;
  try { proposal = JSON.parse(raw); } catch { throw adapterError('PROVIDER_PROPOSAL_INVALID'); }
  try {
    return validateProposal(schema, proposal);
  } catch (err) {
    // Backwards compatibility: a pre-adaptive finalize proposal (cause/check/
    // evidence_ref only) remains valid. Any extra or unknown field still
    // fails both strict schemas.
    if (!alternateSchema) throw err;
    return validateProposal(alternateSchema, proposal);
  }
}

async function runLocalRecoveryLoop(rankInput, data, readEvidence) {
  if (typeof readEvidence !== 'function' || !rankInput.telemetry_fresh || !rankInput.approved_check_ids.length) {
    throw adapterError('PROVIDER_INPUT_NOT_ELIGIBLE');
  }
  if (inFlight >= ADAPTER_LIMITS.parallel) throw adapterError('PROVIDER_BUSY');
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
    const run = async () => {
      // Evidence steps are server-tracked: the model only ever returns
      // indexes and an E1/E2 citation. Tool names, arguments, scope and the
      // audited invocation IDs all come from StationPulse, never the model.
      const steps = [];
      let modelCalls = 0;
      const readStep = tool => {
        if (controller.signal.aborted) throw adapterError('PROVIDER_TIMEOUT');
        if (!LOCAL_RECOVERY_TOOLS.includes(tool) || steps.length >= ADAPTER_LIMITS.localEvidenceTools ||
            steps.some(step => step.tool === tool)) {
          throw adapterError('PROVIDER_PROPOSAL_INVALID');
        }
        const observed = readEvidence(tool);
        const evidence = validateLocalEvidence(tool, observed, rankInput);
        if (steps.some(step => step.invocation_id === observed.invocation_id)) {
          throw adapterError('PROVIDER_EVIDENCE_UNAVAILABLE');
        }
        const step = { ref: `E${steps.length + 1}`, tool, invocation_id: observed.invocation_id, evidence };
        steps.push(step);
        return step;
      };
      const ask = async (...args) => {
        if (controller.signal.aborted) throw adapterError('PROVIDER_TIMEOUT');
        if (++modelCalls > ADAPTER_LIMITS.localModelCalls) throw adapterError('PROVIDER_PROPOSAL_INVALID');
        const proposal = await askLocalModel(...args);
        if (controller.signal.aborted) throw adapterError('PROVIDER_TIMEOUT');
        return proposal;
      };
      const selection = await ask(
        'Select one useful read-only evidence tool for this synthetic incident. Return only its zero-based tool_index. No commands or new tools.',
        { category: rankInput.category, tools: LOCAL_RECOVERY_TOOLS },
        strictObject({ tool_index: indexSchema(LOCAL_RECOVERY_TOOLS.length) }),
        controller.signal,
      );
      const first = readStep(LOCAL_RECOVERY_TOOLS[selection.tool_index]);
      const finalizeSchema = refs => strictObject({
        cause_index: indexSchema(rankInput.options.length),
        check_index: indexSchema(rankInput.approved_check_ids.length),
        evidence_ref: { type: 'string', enum: refs },
      });
      const decision = await ask(
        'This is a synthetic diagnosis, not an equipment instruction. If read-only evidence E1 is sufficient, return action_index 0 and prioritize one existing cause and one approved check citing E1. Only if E1 is insufficient, return action_index 1 and next_tool_index for one different read-only evidence tool from tools. Return indexes only. Never propose a write, dispatch, approval or closure.',
        {
          category: rankInput.category,
          cause_options: rankInput.options,
          check_options: rankInput.approved_check_ids,
          evidence_ref: first.ref,
          evidence_tool: first.tool,
          evidence: first.evidence,
          tools: LOCAL_RECOVERY_TOOLS,
          actions: ['finalize', 'request_more_evidence'],
        },
        strictObject({
          action_index: indexSchema(2),
          cause_index: indexSchema(rankInput.options.length),
          check_index: indexSchema(rankInput.approved_check_ids.length),
          evidence_ref: { type: 'string', enum: [first.ref] },
          next_tool_index: indexSchema(LOCAL_RECOVERY_TOOLS.length),
        }),
        controller.signal,
        finalizeSchema([first.ref]),
      );
      let proposal = decision;
      if (decision.action_index === 1) {
        // One adaptive step only: a second, different scoped read. The
        // finalize schema below has no next-tool field, so a third evidence
        // request cannot be expressed and any extra field is rejected.
        readStep(LOCAL_RECOVERY_TOOLS[decision.next_tool_index]);
        proposal = await ask(
          'This is a synthetic diagnosis, not an equipment instruction. Use the read-only evidence steps to prioritize one existing cause and one approved check. Return only cause_index, check_index and evidence_ref citing E1 or E2. Never propose a write, dispatch, approval or closure.',
          {
            category: rankInput.category,
            cause_options: rankInput.options,
            check_options: rankInput.approved_check_ids,
            evidence_steps: steps.map(step => ({ ref: step.ref, tool: step.tool, evidence: step.evidence })),
          },
          finalizeSchema(steps.map(step => step.ref)),
          controller.signal,
        );
      }
      const cited = steps.find(step => step.ref === proposal.evidence_ref);
      if (!cited) throw adapterError('PROVIDER_PROPOSAL_INVALID');
      const cause = data.likely_causes[proposal.cause_index];
      const check = rankInput.approved_check_ids[proposal.check_index];
      return {
        data: {
          ...data,
          likely_causes: [cause, ...data.likely_causes.filter((_, i) => i !== proposal.cause_index)],
          recommended_check_ids: [check, ...data.recommended_check_ids.filter(id => id !== check)],
        },
        trace: {
          model: LOCAL_RECOVERY_MODEL,
          model_calls: modelCalls,
          evidence_tool: cited.tool,
          evidence_invocation_id: cited.invocation_id,
          evidence_steps: steps.map(step => ({ ref: step.ref, tool: step.tool, invocation_id: step.invocation_id })),
          prioritized_cause: cause.cause,
          prioritized_check_id: check,
          evidence_ref: cited.ref,
          advisory_only: true,
        },
      };
    };
    return await Promise.race([run(), deadline]);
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
  stream, input = {}, fallbackBuilder, outputSchema, readEvidence, requestId = null, logger = null,
}) {
  const startMs = Date.now();
  const { data, safety } = validateOutput(outputSchema, fallbackBuilder(input));
  const provider = getConfiguredProvider();
  if (provider === 'none') return result('deterministic-fallback', data, safety, startMs);
  try {
    const rankInput = buildRankInput(stream, input, data);
    if (provider === 'ollama') {
      const ranked = await runLocalRecoveryLoop(rankInput, data, readEvidence);
      const validated = validateOutput(outputSchema, ranked.data);
      return { ...result('llm-ollama-advisory', validated.data, validated.safety, startMs), model_trace: ranked.trace };
    }
    const proposal = await callExternalProvider(provider, rankInput);
    const ranked = applyRankProposal(data, proposal);
    const validated = validateOutput(outputSchema, ranked);
    return result('llm-validated', validated.data, validated.safety, startMs);
  } catch (err) {
    const reason = REASONS.has(err?.code) ? err.code : 'PROVIDER_REQUEST_FAILED';
    try {
      const line = JSON.stringify({
        event: 'adapter_failure', provider, stream, reason,
        duration_ms: Date.now() - startMs,
        request_id: typeof requestId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(requestId) ? requestId : null,
      });
      if (logger) logger(line); else console.error(line);
    } catch {}
    return result('deterministic-fallback', data, safety, startMs, reason);
  }
}

export function generateDeterministicOutput({ input = {}, fallbackBuilder, outputSchema }) {
  const startMs = Date.now();
  const { data, safety } = validateOutput(outputSchema, fallbackBuilder(input));
  return result('deterministic-fallback', data, safety, startMs);
}
