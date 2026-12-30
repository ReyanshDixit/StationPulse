import fs from 'node:fs';
import { CONFIG } from '../config.js';
import { verifyAuditChain } from '../db/database.js';
import { seedDatabase } from '../db/seed.js';
import { APPROVED_CHECKS, CATEGORY_LABELS } from '../shared/catalog.js';
import { ALLOWED_TRANSITIONS, INCIDENT_STATES, STATE_LABELS } from '../shared/state-machine.js';
import {
  assignTechnician,
  closeIncident,
  confirmClosure,
  createIncident,
  escalateIncident,
  executeCheck,
  getDashboard,
  getIncidentBundle,
  listAuditEvents,
  listIncidents,
  recordRepairEvidence,
  runVerification,
  startRepair,
  submitInfo,
} from '../services/incident-service.js';
import {
  createHttpError,
  getDriverAlternatives,
  getStationDetail,
  listStations,
  simulateTelemetry,
} from '../services/station-service.js';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

export function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export function sendOk(res, data, statusCode = 200) {
  sendJson(res, statusCode, { ok: true, data });
}

export function sendError(res, err) {
  const statusCode = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
  const code = err?.code || (statusCode === 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR');
  const message = err?.message || 'An unexpected error occurred.';
  const errorPayload = { code, message };
  if (err?.details !== undefined) {
    errorPayload.details = err.details;
  }
  sendJson(res, statusCode, { ok: false, error: errorPayload });
}

export async function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        reject(createHttpError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${MAX_BODY_BYTES} bytes.`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (parseErr) {
        reject(createHttpError(400, 'INVALID_JSON', `Malformed JSON request body: ${parseErr.message}`));
      }
    });

    req.on('error', (err) => reject(err));
  });
}

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw createHttpError(400, 'INVALID_PATH_PARAM', `Invalid URL encoding in path segment: ${segment}`);
  }
}

function resetAndReseedDatabase(db) {
  const schemaSql = fs.readFileSync(CONFIG.SCHEMA_PATH, 'utf8');
  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec('DROP TRIGGER IF EXISTS trg_audit_events_no_update;');
  db.exec('DROP TRIGGER IF EXISTS trg_audit_events_no_delete;');
  const tables = [
    'tool_invocations',
    'agent_runs',
    'handoffs',
    'human_confirmations',
    'verification_checks',
    'check_executions',
    'evidence',
    'audit_events',
    'incidents',
    'telemetry_snapshots',
    'batteries',
    'bays',
    'stations',
  ];
  for (const table of tables) {
    db.exec(`DELETE FROM ${table};`);
  }
  db.exec("DELETE FROM sqlite_sequence WHERE name = 'audit_events';");
  db.exec(schemaSql);
  db.exec('PRAGMA foreign_keys = ON;');
  return seedDatabase(db, { skipIfPopulated: false });
}

function activeEngineName() {
  if (CONFIG.LLM_PROVIDER === 'openai' && CONFIG.OPENAI_API_KEY) return 'llm-openai';
  if (CONFIG.LLM_PROVIDER === 'gemini' && CONFIG.GEMINI_API_KEY) return 'llm-gemini';
  return 'deterministic-fallback';
}

export async function handleApiRequest(req, res, { db, url }) {
  const method = (req.method || 'GET').toUpperCase();
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  try {
    // Health & Catalog
    if (method === 'GET' && pathname === '/api/health') {
      return sendOk(res, {
        status: 'ok',
        mode: 'simulation',
        engine: activeEngineName(),
        audit_chain: verifyAuditChain(db),
      });
    }

    if (method === 'GET' && pathname === '/api/catalog') {
      return sendOk(res, {
        categories: CATEGORY_LABELS,
        approved_checks: APPROVED_CHECKS,
        states: INCIDENT_STATES,
        state_labels: STATE_LABELS,
        allowed_transitions: ALLOWED_TRANSITIONS,
        config: {
          max_telemetry_age_ms: CONFIG.MAX_TELEMETRY_AGE_MS,
          max_verification_check_age_ms: CONFIG.MAX_VERIFICATION_CHECK_AGE_MS,
          duplicate_report_window_ms: CONFIG.DUPLICATE_REPORT_WINDOW_MS,
          min_agent_confidence: CONFIG.MIN_AGENT_CONFIDENCE,
          max_failed_guided_checks: CONFIG.MAX_FAILED_GUIDED_CHECKS,
          max_failed_verifications: CONFIG.MAX_FAILED_VERIFICATIONS,
          max_safe_temp_c: CONFIG.MAX_SAFE_TEMP_C,
          min_safe_voltage_v: CONFIG.MIN_SAFE_VOLTAGE_V,
          max_safe_voltage_v: CONFIG.MAX_SAFE_VOLTAGE_V,
          min_passing_charge_voltage_v: CONFIG.MIN_PASSING_CHARGE_VOLTAGE_V,
          min_passing_charge_current_a: CONFIG.MIN_PASSING_CHARGE_CURRENT_A,
          swaps_per_bay_per_hour: CONFIG.SWAPS_PER_BAY_PER_HOUR,
        },
      });
    }

    // Dashboard
    if (method === 'GET' && pathname === '/api/dashboard') {
      return sendOk(res, getDashboard(db));
    }

    // Stations
    if (method === 'GET' && pathname === '/api/stations') {
      return sendOk(res, listStations(db));
    }

    const stationAltMatch = pathname.match(/^\/api\/stations\/([^/]+)\/alternatives$/);
    if (method === 'GET' && stationAltMatch) {
      const stationId = safeDecode(stationAltMatch[1]);
      const minCharged = Number(url.searchParams.get('min_charged_batteries') || 1);
      return sendOk(
        res,
        getDriverAlternatives(db, stationId, {
          minChargedBatteries: Number.isFinite(minCharged) && minCharged >= 1 ? Math.floor(minCharged) : 1,
        }),
      );
    }

    const stationMatch = pathname.match(/^\/api\/stations\/([^/]+)$/);
    if (method === 'GET' && stationMatch) {
      const stationId = safeDecode(stationMatch[1]);
      return sendOk(res, getStationDetail(db, stationId));
    }

    // Telemetry simulation
    if (method === 'POST' && pathname === '/api/simulate/telemetry') {
      const body = await readJsonBody(req);
      return sendOk(res, simulateTelemetry(db, body), 201);
    }

    // Incidents collection
    if (method === 'GET' && pathname === '/api/incidents') {
      const filters = {
        state: url.searchParams.get('state') || undefined,
        station_id: url.searchParams.get('station_id') || undefined,
        category: url.searchParams.get('category') || undefined,
      };
      return sendOk(res, listIncidents(db, filters));
    }

    if (method === 'POST' && pathname === '/api/incidents') {
      const body = await readJsonBody(req);
      const result = await createIncident(db, body);
      return sendOk(res, result, result.duplicate ? 200 : 201);
    }

    // Incident actions
    const incActionMatch = pathname.match(/^\/api\/incidents\/([^/]+)\/([^/]+)$/);
    if (method === 'POST' && incActionMatch) {
      const idOrCode = safeDecode(incActionMatch[1]);
      const action = incActionMatch[2];
      const body = await readJsonBody(req);

      switch (action) {
        case 'info':
          return sendOk(res, await submitInfo(db, idOrCode, body));
        case 'checks':
          return sendOk(res, executeCheck(db, idOrCode, body));
        case 'escalate':
          return sendOk(res, escalateIncident(db, idOrCode, body));
        case 'assign-tech':
          return sendOk(res, assignTechnician(db, idOrCode, body));
        case 'start-repair':
          return sendOk(res, startRepair(db, idOrCode, body));
        case 'repair-evidence':
          return sendOk(res, recordRepairEvidence(db, idOrCode, body));
        case 'verify':
          return sendOk(res, runVerification(db, idOrCode, body));
        case 'confirm':
          return sendOk(res, confirmClosure(db, idOrCode, body));
        case 'close':
          return sendOk(res, closeIncident(db, idOrCode, body));
        default:
          throw createHttpError(404, 'ROUTE_NOT_FOUND', `Unknown incident action: POST ${pathname}`);
      }
    }

    const incMatch = pathname.match(/^\/api\/incidents\/([^/]+)$/);
    if (method === 'GET' && incMatch) {
      const idOrCode = safeDecode(incMatch[1]);
      return sendOk(res, getIncidentBundle(db, idOrCode));
    }

    // Audit trail
    if (method === 'GET' && pathname === '/api/audit') {
      const incidentId = url.searchParams.get('incident_id') || null;
      const limit = url.searchParams.get('limit') || 100;
      return sendOk(res, listAuditEvents(db, { incidentId, limit }));
    }

    if (method === 'GET' && pathname === '/api/audit/verify') {
      return sendOk(res, verifyAuditChain(db));
    }

    // Demo reset
    if (method === 'POST' && pathname === '/api/demo/reset') {
      const seedResult = resetAndReseedDatabase(db);
      return sendOk(res, {
        reset: true,
        ...seedResult,
        audit_chain: verifyAuditChain(db),
      });
    }

    throw createHttpError(404, 'ROUTE_NOT_FOUND', `API endpoint not found: ${method} ${pathname}`);
  } catch (err) {
    return sendError(res, err);
  }
}
