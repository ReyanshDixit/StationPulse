/**
 * Offline-first LLM Adapter with deterministic fallback.
 *
 * Defaults to `engine: 'deterministic-fallback'` whenever no provider/API key
 * is configured. Optional OpenAI / Gemini fetch hooks are strictly wrapped in
 * AbortController timeout + schema validation + invasive-text safety check,
 * falling back immediately on any failure.
 */

import { CONFIG } from '../config.js';
import { validateSchema } from '../shared/schemas.js';
import { validateAgentTextSafety } from '../domain/safety-gate.js';

function getConfiguredProvider() {
  const provider = String(CONFIG.LLM_PROVIDER || 'none').toLowerCase();
  if (provider === 'openai' && CONFIG.OPENAI_API_KEY) {
    return 'openai';
  }
  if (provider === 'gemini' && CONFIG.GEMINI_API_KEY) {
    return 'gemini';
  }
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

function collectTextFields(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(collectTextFields).join(' ');
  if (value && typeof value === 'object') {
    return Object.values(value).map(collectTextFields).join(' ');
  }
  return '';
}

async function callExternalProvider(provider, { stream, prompt, input }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.LLM_TIMEOUT_MS);

  try {
    const userPayload = JSON.stringify({ stream, prompt, input });
    if (provider === 'openai') {
      const resp = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${CONFIG.OPENAI_API_KEY}`,
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
          response_format: { type: 'json_object' },
          temperature: 0.1,
          messages: [
            {
              role: 'system',
              content:
                'You are StationPulse EV swap station diagnostic assistant. Respond with strict JSON only. Never suggest opening enclosures, bypassing breakers/BMS, touching live wires, or forcing switches.',
            },
            { role: 'user', content: userPayload },
          ],
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        throw new Error(`OpenAI HTTP ${resp.status}`);
      }
      const json = await resp.json();
      const raw = json?.choices?.[0]?.message?.content;
      return JSON.parse(raw);
    }

    if (provider === 'gemini') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(CONFIG.GEMINI_API_KEY)}`;
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          generationConfig: { responseMimeType: 'application/json', temperature: 0.1 },
          contents: [
            {
              parts: [
                {
                  text: `StationPulse EV swap station assistant. Strict JSON only. Never suggest invasive electrical actions.\n${userPayload}`,
                },
              ],
            },
          ],
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        throw new Error(`Gemini HTTP ${resp.status}`);
      }
      const json = await resp.json();
      const raw = json?.candidates?.[0]?.content?.parts?.[0]?.text;
      return JSON.parse(raw);
    }

    throw new Error(`Unsupported LLM provider: ${provider}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Produce a validated structured output for an agent stream.
 * Always falls back safely to `fallbackBuilder(input)` if offline or on any error.
 */
export async function generateStructuredOutput({
  stream,
  input = {},
  prompt = '',
  fallbackBuilder,
  outputSchema = null,
  extractText = collectTextFields,
}) {
  const startMs = Date.now();
  const fallbackData = fallbackBuilder(input);
  const fallbackSafety = validateAgentTextSafety(extractText(fallbackData));
  const provider = getConfiguredProvider();

  if (provider === 'none') {
    return {
      engine: 'deterministic-fallback',
      data: fallbackData,
      fallback_reason: null,
      safety_verdict: fallbackSafety,
      duration_ms: Date.now() - startMs,
    };
  }

  try {
    const candidate = await callExternalProvider(provider, { stream, prompt, input });

    if (outputSchema) {
      const schemaRes = validateSchema(outputSchema, candidate, `${stream}.output`);
      if (!schemaRes.ok) {
        throw new Error(`Schema validation failed: ${schemaRes.errors.join('; ')}`);
      }
    }

    const safetyRes = validateAgentTextSafety(extractText(candidate));
    if (!safetyRes.safe) {
      throw new Error(
        `Safety validation rejected invasive instruction: ${safetyRes.violations.map((v) => v.code).join(', ')}`
      );
    }

    return {
      engine: 'llm-validated',
      data: candidate,
      fallback_reason: null,
      safety_verdict: safetyRes,
      duration_ms: Date.now() - startMs,
    };
  } catch (err) {
    return {
      engine: 'deterministic-fallback',
      data: fallbackData,
      fallback_reason: err?.message || 'LLM call failed',
      safety_verdict: fallbackSafety,
      duration_ms: Date.now() - startMs,
    };
  }
}

/**
 * Synchronous deterministic wrapper for fast non-async stream execution.
 */
export function generateDeterministicOutput({
  input = {},
  fallbackBuilder,
  outputSchema = null,
  extractText = collectTextFields,
}) {
  const startMs = Date.now();
  const data = fallbackBuilder(input);
  if (outputSchema) {
    const res = validateSchema(outputSchema, data, 'deterministic.output');
    if (!res.ok) {
      throw new Error(`Deterministic builder failed schema check: ${res.errors.join('; ')}`);
    }
  }
  const safetyVerdict = validateAgentTextSafety(extractText(data));
  return {
    engine: 'deterministic-fallback',
    data,
    fallback_reason: null,
    safety_verdict: safetyVerdict,
    duration_ms: Date.now() - startMs,
  };
}
