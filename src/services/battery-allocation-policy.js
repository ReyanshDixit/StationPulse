import { CONFIG } from '../config.js';
import { detectHazards } from '../domain/safety-gate.js';
import { computeTelemetryFreshness, driverEligibility } from './driver-eligibility.js';
import { createHttpError } from './station-service.js';

const STATION_ID = /^STN-[A-Z0-9]+(?:-[A-Z0-9]+)*$/;

export const ALLOCATION_MODEL = Object.freeze({
  nominal_range_km: 80,
  reserve_pct: 20,
  minimum_health_pct: 70,
  load_factors: Object.freeze({ light: 1, standard: 0.85, heavy: 0.7 }),
  cycle_derating_divisor: 20000,
  minimum_cycle_factor: 0.65,
});

export const LIMITS = Object.freeze({ stations: 100, bays: 100, ready_batteries: 200, alternatives: 5 });
export const capacityError = () => createHttpError(409, 'BATTERY_ALLOCATION_CAPACITY', 'The local allocation stock bound was exceeded; no allocation was made.');

function validBatteryMetrics(battery) {
  return battery.chemistry === 'LFP-48V' &&
    Number.isInteger(battery.soc_pct) && battery.soc_pct >= 80 && battery.soc_pct <= 100 &&
    Number.isInteger(battery.soh_pct) && battery.soh_pct >= ALLOCATION_MODEL.minimum_health_pct && battery.soh_pct <= 100 &&
    Number.isSafeInteger(battery.cycle_count) && battery.cycle_count >= 0 &&
    Number.isFinite(battery.temp_c) && battery.temp_c >= 0 && battery.temp_c <= CONFIG.MAX_SAFE_TEMP_C;
}

export function estimateSyntheticRangeKm(battery, load) {
  if (!battery || !validBatteryMetrics(battery) || !Object.hasOwn(ALLOCATION_MODEL.load_factors, load)) return null;
  const cycleFactor = Math.max(ALLOCATION_MODEL.minimum_cycle_factor, 1 - battery.cycle_count / ALLOCATION_MODEL.cycle_derating_divisor);
  return Math.floor(ALLOCATION_MODEL.nominal_range_km * battery.soc_pct / 100 * battery.soh_pct / 100 *
    ALLOCATION_MODEL.load_factors[load] * (1 - ALLOCATION_MODEL.reserve_pct / 100) * cycleFactor);
}

function freshHealthyTelemetry(row, nowMs) {
  return Boolean(row && computeTelemetryFreshness(row, nowMs).fresh && row.network_status === 'CONNECTED' &&
    row.error_code === null && !detectHazards({ telemetry: row }).hasHazard);
}

function readBounded(statement, argument, max) {
  const rows = statement.all(argument, max + 1);
  if (rows.length > max) throw capacityError();
  return rows;
}

export function suitableCandidates(db, station, ledger, request, nowMs) {
  if (station.is_simulated !== 1 || !['ONLINE', 'DEGRADED'].includes(station.status) || !STATION_ID.test(station.id) || station.id.length > 64) return [];
  const latest = db.prepare('SELECT * FROM telemetry_snapshots WHERE station_id=? AND bay_code IS ? ORDER BY observed_at DESC,rowid DESC LIMIT 1');
  const aggregate = latest.get(station.id, null);
  if (aggregate && !freshHealthyTelemetry(aggregate, nowMs)) return [];
  const bays = readBounded(db.prepare('SELECT * FROM bays WHERE station_id=? ORDER BY bay_code LIMIT ?'), station.id, LIMITS.bays);
  const healthyBays = bays.filter(bay => bay.status === 'AVAILABLE' && freshHealthyTelemetry(latest.get(station.id, bay.bay_code), nowMs));
  if (healthyBays.length === 0) return [];
  const batteries = readBounded(db.prepare("SELECT * FROM batteries WHERE station_id=? AND status='READY' ORDER BY id LIMIT ?"), station.id, LIMITS.ready_batteries);
  const candidates = [];
  const references = db.prepare('SELECT station_id,bay_code FROM bays WHERE current_battery_id=? LIMIT 2');
  for (const battery of batteries) {
    const custody = ledger.batteries.get(battery.id);
    if (!custody || custody.holder !== `station:${station.id}` || custody.open_case_id || custody.status !== 'READY') continue;
    if (!validBatteryMetrics(battery) || !computeTelemetryFreshness({ is_simulated: 1, observed_at: battery.updated_at }, nowMs).fresh) continue;
    const linkedBays = references.all(battery.id);
    if (battery.bay_code ? linkedBays.length !== 1 || linkedBays[0].station_id !== station.id || linkedBays[0].bay_code !== battery.bay_code : linkedBays.length !== 0) throw createHttpError(409, 'CUSTODY_CONFLICT', 'Battery inventory has contradictory bay references; allocation stopped.');
    const eligibility = driverEligibility(db, station, healthyBays, [battery], nowMs);
    if (!eligibility.aggregate_usable || eligibility.eligible_bay_count === 0 || eligibility.eligible_ready_count !== 1) continue;
    const estimated = estimateSyntheticRangeKm(battery, request.load);
    if (estimated !== null && estimated >= request.trip_km) candidates.push({ battery, estimated_range_km: estimated });
  }
  return candidates.sort((a, b) => a.estimated_range_km - b.estimated_range_km || a.battery.cycle_count - b.battery.cycle_count || a.battery.id.localeCompare(b.battery.id, 'en'));
}
