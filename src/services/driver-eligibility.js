import { CONFIG } from '../config.js';
import { detectHazards } from '../domain/safety-gate.js';

export function computeTelemetryFreshness(telemetry, nowMs = Date.now()) {
  const observedMs = typeof telemetry?.observed_at === 'string' ? Date.parse(telemetry.observed_at) : NaN;
  if (telemetry?.is_simulated !== 1 || !Number.isFinite(observedMs) || new Date(observedMs).toISOString() !== telemetry.observed_at || !Number.isFinite(nowMs)) return { fresh: false, age_minutes: null };
  const ageMs = nowMs - observedMs;
  return { fresh: ageMs >= -60000 && ageMs <= CONFIG.MAX_TELEMETRY_AGE_MS, age_minutes: Number((ageMs / 60000).toFixed(1)) };
}

function usableTelemetry(row, nowMs) {
  return computeTelemetryFreshness(row, nowMs).fresh && row.network_status === 'CONNECTED' && row.mains_voltage_v > 0 && !detectHazards({ telemetry: row }).safetyLock;
}

export function driverEligibility(db, station, bays, batteries, nowMs = Date.now()) {
  const latest = db.prepare('SELECT * FROM telemetry_snapshots WHERE station_id=? AND bay_code IS ? ORDER BY observed_at DESC,rowid DESC LIMIT 1');
  const aggregate = latest.get(station.id, null);
  const aggregateUsable = !aggregate || usableTelemetry(aggregate, nowMs);
  const available = bays.filter(b => b.status === 'AVAILABLE');
  const ready = batteries.filter(b => b.status === 'READY' && Number.isFinite(b.soc_pct) && b.soc_pct >= 80 && Number.isFinite(b.temp_c) && b.temp_c <= CONFIG.MAX_SAFE_TEMP_C && (!b.bay_code || available.some(bay => bay.bay_code === b.bay_code)));
  const eligibleBays = station.is_simulated && station.status !== 'OFFLINE' && aggregateUsable
    ? available.filter(bay => usableTelemetry(latest.get(station.id, bay.bay_code), nowMs)) : [];
  const eligibleReady = ready.filter(b => !b.bay_code || eligibleBays.some(bay => bay.bay_code === b.bay_code));
  return {
    ready_count: ready.length,
    available_count: available.length,
    eligible_ready_count: eligibleReady.length,
    eligible_bay_count: eligibleBays.length,
    aggregate_usable: aggregateUsable,
  };
}
