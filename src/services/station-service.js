import { CONFIG, isDemoMode } from '../config.js';
import { appendAuditEvent, generateId, verifyAuditChain, verifyAuditHistory, withTransaction } from '../db/database.js';
import { computeTelemetryFreshness, driverEligibility } from './driver-eligibility.js';
export { computeTelemetryFreshness } from './driver-eligibility.js';
import { assertValid, SCHEMAS } from '../shared/schemas.js';

export function createHttpError(statusCode, code, message, details = undefined) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
}

const TELEMETRY_PRESETS = {
  HEALTHY: {
    mains_voltage_v: 231.0,
    mains_frequency_hz: 50.0,
    output_voltage_v: 58.2,
    output_current_a: 14.5,
    ambient_temp_c: 28.5,
    pack_temp_c: 29.8,
    error_code: null,
    network_status: 'CONNECTED',
  },
  FAULT_CONNECTOR: {
    mains_voltage_v: 230.8,
    mains_frequency_hz: 50.0,
    output_voltage_v: 48.1,
    output_current_a: 0.1,
    ambient_temp_c: 29.8,
    pack_temp_c: 31.6,
    error_code: 'ERR_CONNECTOR_SEAT_04',
    network_status: 'CONNECTED',
  },
  POWER_OUTAGE: {
    mains_voltage_v: 0.0,
    mains_frequency_hz: 0.0,
    output_voltage_v: 0.0,
    output_current_a: 0.0,
    ambient_temp_c: 30.0,
    pack_temp_c: 30.5,
    error_code: 'ERR_MAINS_LOSS',
    network_status: 'OFFLINE',
  },
  THERMAL_SPIKE: {
    mains_voltage_v: 182.0,
    mains_frequency_hz: 49.2,
    output_voltage_v: 0.0,
    output_current_a: 0.0,
    ambient_temp_c: 37.5,
    pack_temp_c: 51.4,
    error_code: 'ERR_THERMAL_OVERLOAD',
    network_status: 'INTERMITTENT',
  },
  STALE: {
    mains_voltage_v: 230.5,
    mains_frequency_hz: 50.0,
    output_voltage_v: 57.6,
    output_current_a: 11.2,
    ambient_temp_c: 29.5,
    pack_temp_c: 31.2,
    error_code: null,
    network_status: 'OFFLINE',
  },
};


function hydrateTelemetry(row, nowMs = Date.now()) {
  if (!row || row.is_simulated !== 1) return null;
  const { fresh, age_minutes } = computeTelemetryFreshness(row, nowMs);
  return {
    ...row,
    is_simulated: Boolean(row.is_simulated),
    fresh,
    age_minutes,
  };
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function enrichStation(station, bays, batteries, latestTelemetryRaw, nowMs = Date.now()) {
  const latestTelemetry = hydrateTelemetry(latestTelemetryRaw, nowMs);
  const readyBatteriesCount = batteries.filter(b => b.soc_pct >= 80 && b.status === 'READY' && (!b.bay_code || bays.some(bay => bay.bay_code === b.bay_code && bay.status === 'AVAILABLE'))).length;
  const availableBaysCount = bays.filter((b) => b.status === 'AVAILABLE').length;
  const unavailableBaysCount = bays.filter((b) => ['UNAVAILABLE', 'LOCKED_SAFETY'].includes(b.status)).length;
  const degradedBaysCount = bays.filter((b) => b.status === 'DEGRADED').length;

  return {
    ...station,
    is_simulated: Boolean(station.is_simulated),
    bays,
    batteries,
    latest_telemetry: latestTelemetry,
    telemetry_fresh: latestTelemetry ? latestTelemetry.fresh : false,
    telemetry_age_minutes: latestTelemetry ? latestTelemetry.age_minutes : null,
    ready_batteries_count: readyBatteriesCount,
    available_bays_count: availableBaysCount,
    unavailable_bays_count: unavailableBaysCount,
    degraded_bays_count: degradedBaysCount,
  };
}

export function listStations(db, { nowMs = Date.now() } = {}) {
  const stations = db.prepare('SELECT * FROM stations WHERE is_simulated=1 ORDER BY id ASC').all();
  const allBays = db.prepare('SELECT * FROM bays ORDER BY station_id ASC, bay_code ASC').all();
  const allBatteries = db.prepare('SELECT * FROM batteries ORDER BY station_id ASC, id ASC').all();

  const baysByStation = new Map();
  for (const bay of allBays) {
    if (!baysByStation.has(bay.station_id)) baysByStation.set(bay.station_id, []);
    baysByStation.get(bay.station_id).push(bay);
  }

  const batsByStation = new Map();
  for (const bat of allBatteries) {
    if (!batsByStation.has(bat.station_id)) batsByStation.set(bat.station_id, []);
    batsByStation.get(bat.station_id).push(bat);
  }

  const latestTelemetryStmt = db.prepare(`
    SELECT * FROM telemetry_snapshots
    WHERE station_id = ?
    ORDER BY observed_at DESC, rowid DESC
    LIMIT 1
  `);

  return stations.map((st) =>
    enrichStation(
      st,
      baysByStation.get(st.id) || [],
      batsByStation.get(st.id) || [],
      latestTelemetryStmt.get(st.id) || null,
      nowMs,
    ),
  );
}

export function getStationDetail(db, stationId, { nowMs = Date.now() } = {}) {
  const station = db.prepare('SELECT * FROM stations WHERE id = ?').get(stationId);
  if (!station || station.is_simulated !== 1) {
    throw createHttpError(404, 'STATION_NOT_FOUND', `Station not found: ${stationId}`);
  }
  const bays = db.prepare('SELECT * FROM bays WHERE station_id = ? ORDER BY bay_code ASC').all(stationId);
  const batteries = db.prepare('SELECT * FROM batteries WHERE station_id = ? ORDER BY id ASC').all(stationId);
  const recentRows = db.prepare('SELECT * FROM telemetry_snapshots WHERE station_id = ? ORDER BY observed_at DESC, rowid DESC LIMIT 15').all(stationId);
  const recentTelemetry = recentRows.map(t => hydrateTelemetry(t, nowMs)).filter(Boolean);
  const latestRaw = recentRows[0] || null;
  const enriched = enrichStation(station, bays, batteries, latestRaw, nowMs);
  return {
    ...enriched,
    recent_telemetry: recentTelemetry,
  };
}

export function getDriverAlternatives(db, originStationId, { minChargedBatteries = 1, nowMs = Date.now() } = {}) {
  if (!Number.isInteger(minChargedBatteries) || minChargedBatteries < 1 || minChargedBatteries > 20) throw createHttpError(400, 'INVALID_STOCK_REQUIREMENT', 'Minimum ready packs must be 1–20');
  const all = listStations(db, { nowMs });
  const origin = all.find((s) => s.id === originStationId);
  if (!origin) {
    throw createHttpError(404, 'STATION_NOT_FOUND', `Origin station not found: ${originStationId}`);
  }

  const affectedBays = origin.bays
    .filter((b) => ['UNAVAILABLE', 'LOCKED_SAFETY', 'DEGRADED'].includes(b.status))
    .map((b) => ({
      bay_code: b.bay_code,
      status: b.status,
      reason: b.status_reason || null,
    }));

  const affectedBayNotice = affectedBays.length
    ? `${affectedBays.map((b) => `${b.bay_code} (${b.status})`).join(', ')} currently unavailable at ${origin.name}.`
    : `All bays at ${origin.name} are currently operational.`;

  const freshAlternatives = [];
  const staleStations = [];

  for (const candidate of all) {
    if (candidate.id === origin.id) continue;
    const eligible = driverEligibility(db, candidate, candidate.bays, candidate.batteries, nowMs);
    const distanceKm = Number(haversineKm(origin.lat, origin.lng, candidate.lat, candidate.lng).toFixed(1));
    const etaMinutes = Math.max(4, Math.round(distanceKm * 3.2 + 2));

    const entry = {
      station_id: candidate.id,
      name: candidate.name,
      area: candidate.area,
      status: candidate.status,
      distance_km: distanceKm,
      eta_minutes: etaMinutes,
      ready_batteries_count: candidate.ready_batteries_count,
      available_bays_count: candidate.available_bays_count,
      total_bays: candidate.total_bays,
      telemetry_fresh: candidate.telemetry_fresh,
      telemetry_age_minutes: candidate.telemetry_age_minutes,
      last_observed_at: candidate.latest_telemetry?.observed_at || null,
      is_simulated: true,
    };

    if (!candidate.telemetry_fresh) {
      staleStations.push({
        ...entry,
        recommended: false,
        reason: candidate.telemetry_age_minutes !== null
          ? `Excluded from primary ranking: telemetry is stale (${candidate.telemetry_age_minutes} min old, SLA <= ${Math.round(CONFIG.MAX_TELEMETRY_AGE_MS / 60000)} min).`
          : 'Excluded from primary ranking: no telemetry snapshot available.',
      });
      continue;
    }

    if (candidate.status === 'OFFLINE' || eligible.eligible_bay_count === 0) {
      staleStations.push({
        ...entry,
        recommended: false,
        reason: 'Excluded: no available bay has fresh, healthy, exact-scope simulated telemetry, or the station is offline.',
      });
      continue;
    }

    if (eligible.eligible_ready_count < minChargedBatteries) {
      staleStations.push({
        ...entry,
        recommended: false,
        reason: `Low eligible stock: ${eligible.eligible_ready_count} pack(s) at verified available bays or unallocated (minimum ${minChargedBatteries}).`,
      });
      continue;
    }

    const reasonParts = [
      `${eligible.eligible_ready_count} eligible ready packs (>=80% SOC)`,
      `${eligible.eligible_bay_count}/${candidate.total_bays} bays with fresh exact evidence`,
      `fresh telemetry (${candidate.telemetry_age_minutes}m ago)`,
      `~${etaMinutes} min (${distanceKm} km)`,
    ];
    if (candidate.status === 'DEGRADED') {
      reasonParts.push('operating in degraded mode');
    }

    freshAlternatives.push({
      ...entry,
      available_bays_count: eligible.eligible_bay_count,
      ready_batteries_count: eligible.eligible_ready_count,
      recommended: true,
      score: Number((eligible.eligible_ready_count * 10 - etaMinutes - (candidate.status === 'DEGRADED' ? 15 : 0)).toFixed(1)),
      reason: `Recommended: ${reasonParts.join(' · ')}.`,
    });
  }

  freshAlternatives.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.eta_minutes - b.eta_minutes;
  });
  staleStations.sort((a, b) => a.eta_minutes - b.eta_minutes);

  return {
    origin_station_id: origin.id,
    origin_station_name: origin.name,
    origin_status: origin.status,
    origin_telemetry_fresh: origin.telemetry_fresh,
    origin_telemetry_age_minutes: origin.telemetry_age_minutes,
    affected_bays: affectedBays,
    affected_bay_notice: affectedBayNotice,
    max_telemetry_age_minutes: Math.round(CONFIG.MAX_TELEMETRY_AGE_MS / 60000),
    recommendation_basis: 'SIMULATED_FRESH_TELEMETRY_AND_READY_PACKS',
    alternatives: freshAlternatives,
    fresh_alternatives: freshAlternatives,
    stale_stations: staleStations,
    summary: freshAlternatives.length
      ? `Top backup: ${freshAlternatives[0].name} (${freshAlternatives[0].ready_batteries_count} ready packs, ~${freshAlternatives[0].eta_minutes} min). ${staleStations.length} station(s) excluded or stale.`
      : `No fresh nearby backup stations currently meet ready-pack criteria (${staleStations.length} stale/excluded).`,
  };
}

export function simulateTelemetry(db, payload, { nowMs = Date.now(), authenticated = false } = {}) {
  if (CONFIG.MODE === 'simulation' && !authenticated && !isDemoMode()) {
    throw createHttpError(403, 'TELEMETRY_PRESET_REQUIRES_DEMO', 'Telemetry presets require explicit offline demo mode or authenticated organization rehearsal.');
  }
  return withTransaction(db, () => {
  if (!verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) throw createHttpError(409, 'AUDIT_CHAIN_INVALID', 'Audit integrity or semantic history check failed');
  assertValid(SCHEMAS.simulateTelemetry, payload, 'simulateTelemetry');

  const station = db.prepare('SELECT id, name, is_simulated FROM stations WHERE id = ?').get(payload.station_id);
  if (!station || station.is_simulated !== 1) {
    throw createHttpError(404, 'STATION_NOT_FOUND', `Station not found: ${payload.station_id}`);
  }

  let bayCode = null;
  if (payload.bay_id) {
    const bay = db
      .prepare('SELECT bay_code FROM bays WHERE station_id = ? AND (bay_code = ? OR id = ?)')
      .get(payload.station_id, payload.bay_id, payload.bay_id);
    if (!bay) {
      throw createHttpError(400, 'INVALID_BAY', `Bay "${payload.bay_id}" does not exist on station ${payload.station_id}`);
    }
    bayCode = bay.bay_code;
  }

  const presetKey = payload.preset || 'HEALTHY';
  const presetValues = TELEMETRY_PRESETS[presetKey];
  if (!Object.hasOwn(TELEMETRY_PRESETS, presetKey)) {
    throw createHttpError(400, 'INVALID_PRESET', `Unknown telemetry preset: ${presetKey}`);
  }

  const ageMinutes = presetKey === 'STALE'
    ? Math.max(payload.age_minutes ?? 35, Math.floor(CONFIG.MAX_TELEMETRY_AGE_MS / 60000) + 1)
    : (payload.age_minutes ?? 0);
  const observedAt = new Date(nowMs - ageMinutes * 60 * 1000).toISOString();
  const id = generateId('tel');

  let agedSnapshots = 0;
  if (presetKey === 'STALE') {
    const olderThanStale = new Date(nowMs - (ageMinutes + 1) * 60 * 1000).toISOString();
    agedSnapshots = Number(db.prepare(`
      UPDATE telemetry_snapshots
      SET observed_at = ?
      WHERE station_id = ? AND is_simulated = 1 AND observed_at > ? AND (? IS NULL OR bay_code = ?)
    `).run(olderThanStale, payload.station_id, observedAt, bayCode, bayCode).changes);
  }

  db.prepare(`
    INSERT INTO telemetry_snapshots (
      id, station_id, bay_code, mains_voltage_v, mains_frequency_hz,
      output_voltage_v, output_current_a, ambient_temp_c, pack_temp_c,
      error_code, network_status, observed_at, is_simulated
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).run(
    id,
    payload.station_id,
    bayCode,
    presetValues.mains_voltage_v,
    presetValues.mains_frequency_hz,
    presetValues.output_voltage_v,
    presetValues.output_current_a,
    presetValues.ambient_temp_c,
    presetValues.pack_temp_c,
    presetValues.error_code,
    presetValues.network_status,
    observedAt,
  );

  const inserted = db.prepare('SELECT * FROM telemetry_snapshots WHERE id = ?').get(id);
  const telemetry = hydrateTelemetry(inserted, nowMs);

  appendAuditEvent(db, {
    incidentId: null,
    eventType: 'SIM_TELEMETRY_INJECTED',
    fromState: null,
    toState: null,
    actorRole: 'system',
    actorName: 'Telemetry Simulator',
    payload: {
      telemetry_id: id,
      station_id: payload.station_id,
      bay_code: bayCode,
      preset: presetKey,
      age_minutes: ageMinutes,
      observed_at: observedAt,
      aged_simulated_snapshots: agedSnapshots,
      fresh: telemetry.fresh,
      error_code: presetValues.error_code,
    },
  });

  return {
    telemetry,
    station_id: payload.station_id,
    preset: presetKey,
    telemetry_fresh: telemetry.fresh,
    telemetry_age_minutes: telemetry.age_minutes,
  };
  });
}
