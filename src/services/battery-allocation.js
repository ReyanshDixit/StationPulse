import { containsCredentialText } from '../agent/tools.js';
import { appendAuditEvent, hasTrustedTransactionAudit, verifyAuditChain, verifyAuditHistory, withTransaction } from '../db/database.js';
import { createHttpError } from './station-service.js';
import { allocateCustody, batteryLedger } from './battery-custody.js';

import { ALLOCATION_MODEL, LIMITS, capacityError, suitableCandidates } from './battery-allocation-policy.js';

export { ALLOCATION_MODEL, estimateSyntheticRangeKm } from './battery-allocation-policy.js';

const FIELDS = ['station_id', 'driver_id', 'trip_km', 'load', 'actor_role', 'actor_name'];
const SLUG = /^[a-z][a-z0-9._-]{1,63}$/;
const STATION_ID = /^STN-[A-Z0-9]+(?:-[A-Z0-9]+)*$/;

const invalid = () => createHttpError(400, 'VALIDATION_ERROR', 'Provide a simulated station, driver identifier, positive trip distance up to 200 km, load and staff actor.');

function validateBody(body) {
  if (!body || typeof body !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(body))) throw invalid();
  const keys = Reflect.ownKeys(body);
  if (keys.length !== FIELDS.length || !keys.every(key => typeof key === 'string' && FIELDS.includes(key))) throw invalid();
  const payload = {};
  for (const field of FIELDS) {
    const property = Object.getOwnPropertyDescriptor(body, field);
    if (!property || property.enumerable !== true || !Object.hasOwn(property, 'value')) throw invalid();
    payload[field] = property.value;
  }
  if (typeof payload.station_id !== 'string' || payload.station_id.length > 64 || !STATION_ID.test(payload.station_id) ||
    typeof payload.driver_id !== 'string' || !SLUG.test(payload.driver_id) ||
    typeof payload.actor_name !== 'string' || !SLUG.test(payload.actor_name) ||
    typeof payload.trip_km !== 'number' || !Number.isFinite(payload.trip_km) || payload.trip_km <= 0 || payload.trip_km > 200 ||
    typeof payload.load !== 'string' || !Object.hasOwn(ALLOCATION_MODEL.load_factors, payload.load)) throw invalid();
  if (containsCredentialText(payload)) throw createHttpError(400, 'SYNTHETIC_DATA_REQUIRED', 'Only synthetic identifiers and trip fixtures may be used.');
  if (!['ops', 'partner'].includes(payload.actor_role)) throw createHttpError(403, 'FORBIDDEN_ROLE', 'Only simulated operations or partner staff may allocate a battery.');
  return payload;
}

function alternativesFor(db, stationId, ledger, request, nowMs) {
  const stations = db.prepare('SELECT * FROM stations WHERE is_simulated=1 AND id<>? ORDER BY id LIMIT ?').all(stationId, LIMITS.stations + 1);
  if (stations.length > LIMITS.stations) throw capacityError();
  const alternatives = [];
  for (const station of stations) {
    const candidates = suitableCandidates(db, station, ledger, request, nowMs);
    if (candidates.length) alternatives.push({ station_id: station.id, station_name: typeof station.name === 'string' && station.name.length <= 120 && !containsCredentialText(station.name) ? station.name : station.id, estimated_range_km: candidates[0].estimated_range_km, battery_count: candidates.length });
  }
  return alternatives.sort((a, b) => a.estimated_range_km - b.estimated_range_km || a.station_id.localeCompare(b.station_id, 'en')).slice(0, LIMITS.alternatives);
}

function recordUnallocated(db, request, outcome, reason, alternatives, activeBattery = null) {
  appendAuditEvent(db, {
    eventType: outcome === 'NO_MATCH' ? 'TRACK1_NO_MATCH' : 'TRACK1_ALREADY_ASSIGNED',
    actorRole: request.actor_role,
    actorName: request.actor_name,
    payload: {
      version: 1,
      synthetic: true,
      station_id: request.station_id,
      driver_id: request.driver_id,
      required_trip_km: request.trip_km,
      load: request.load,
      outcome,
      battery_id: activeBattery?.battery_id ?? null,
      reason,
      alternatives,
    },
  });
  return {
    outcome,
    battery_id: activeBattery?.battery_id ?? null,
    holder: activeBattery?.holder ?? null,
    custody_event_id: null,
    estimated_range_km: null,
    required_trip_km: request.trip_km,
    reason,
    alternatives,
  };
}

export function allocateBattery(db, body, { nowMs = Date.now() } = {}) {
  const request = validateBody(body);
  if (!Number.isSafeInteger(nowMs) || !Number.isFinite(new Date(nowMs).getTime())) throw invalid();
  return withTransaction(db, () => {
    if (!hasTrustedTransactionAudit(db) || !verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) throw createHttpError(409, 'AUDIT_CHAIN_INVALID', 'Allocation requires a verified audit chain and incident history.');
    const station = db.prepare('SELECT * FROM stations WHERE id=? AND is_simulated=1').get(request.station_id);
    if (!station) throw createHttpError(404, 'STATION_NOT_FOUND', 'Simulated station not found.');
    const ledger = batteryLedger(db);
    if (!(ledger?.batteries instanceof Map)) throw createHttpError(409, 'AUDIT_CHAIN_INVALID', 'Battery custody could not be verified.');
    const activeBattery = [...ledger.batteries.values()].find(battery => battery.holder === `driver:${request.driver_id}`);
    if (activeBattery) return recordUnallocated(db, request, 'ALREADY_ASSIGNED', 'This simulated driver already holds a pack. Record its actual synthetic return before issuing another.', [], activeBattery);
    const candidates = suitableCandidates(db, station, ledger, request, nowMs);
    if (!candidates.length) {
      const alternatives = alternativesFor(db, station.id, ledger, request, nowMs);
      const reason = alternatives.length
        ? 'No suitable ready pack at this station. Other simulated stations have eligible estimates now; stock is not reserved there.'
        : 'No suitable ready pack found. Wait for fresh eligible stock or revise the simulated trip. No pack was issued.';
      return recordUnallocated(db, request, 'NO_MATCH', reason, alternatives);
    }
    const { battery, estimated_range_km } = candidates[0];
    const reason = `Selected the smallest sufficient eligible ready pack: ${estimated_range_km} km illustrative range for a ${request.trip_km} km ${request.load}-load trip, SOC ${battery.soc_pct}%, SOH ${battery.soh_pct}%, ${battery.cycle_count} cycles and 20% modeled reserve. This is not a real-world range or safety guarantee.`;
    const decision = {
      estimated_range_km,
      required_trip_km: request.trip_km,
      load: request.load,
      soc_pct: battery.soc_pct,
      soh_pct: battery.soh_pct,
      cycle_count: battery.cycle_count,
      reason,
    };
    const result = allocateCustody(db, { battery_id: battery.id, station_id: station.id, driver_id: request.driver_id, actor_role: request.actor_role, actor_name: request.actor_name, decision }, { nowMs });
    const updated = db.prepare('SELECT status,bay_code FROM batteries WHERE id=?').get(battery.id);
    if (result?.battery_id !== battery.id || result.holder !== `driver:${request.driver_id}` || typeof result.custody_event_id !== 'string' ||
      updated?.status !== 'ISSUED' || updated.bay_code !== null || !verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) {
      throw createHttpError(409, 'AUDIT_CHAIN_INVALID', 'Allocation integrity postcondition failed; the transaction was rolled back.');
    }
    return {
      outcome: 'ALLOCATED',
      battery_id: result.battery_id,
      holder: result.holder,
      custody_event_id: result.custody_event_id,
      estimated_range_km,
      required_trip_km: request.trip_km,
      reason,
      alternatives: [],
    };
  });
}
