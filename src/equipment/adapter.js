import crypto from 'node:crypto';
import { CONFIG } from '../config.js';
import { appendAuditEvent, generateId, verifyAuditChain, verifyAuditHistory, withTransaction } from '../db/database.js';

// Read-only equipment adapter contract. There is deliberately no actuation
// method: proposeAction records intent in the audit log only. Real equipment
// sources stay denied until the certification gate in
// docs/equipment-readiness.md is opened by reviewed code change.

export function equipmentAdapterMode() {
  const mode = (process.env.STATIONPULSE_EQUIPMENT_ADAPTER || 'none').toLowerCase();
  if (!['none', 'hil-simulator'].includes(mode)) {
    throw new Error('Invalid STATIONPULSE_EQUIPMENT_ADAPTER: use none or hil-simulator. Real equipment is not enabled.');
  }
  return mode;
}

const SCENARIOS = {
  healthy: { mains_voltage_v: 415, mains_frequency_hz: 50, output_voltage_v: 58.2, output_current_a: 14.2, ambient_temp_c: 31, pack_temp_c: 32.5, error_code: null, network_status: 'CONNECTED', age_ms: 0 },
  connector_fault: { mains_voltage_v: 415, mains_frequency_hz: 50, output_voltage_v: 54.1, output_current_a: 4.3, ambient_temp_c: 33, pack_temp_c: 36.8, error_code: 'CONNECTOR_FAULT', network_status: 'CONNECTED', age_ms: 0 },
  thermal_rise: { mains_voltage_v: 415, mains_frequency_hz: 50, output_voltage_v: 57.0, output_current_a: 12.0, ambient_temp_c: 44, pack_temp_c: 61.0, error_code: 'THERMAL_WARNING', network_status: 'CONNECTED', age_ms: 0 },
  stale_feed: { mains_voltage_v: 415, mains_frequency_hz: 50, output_voltage_v: 58.2, output_current_a: 14.2, ambient_temp_c: 31, pack_temp_c: 32.5, error_code: null, network_status: 'INTERMITTENT', age_ms: 35 * 60000 },
  dropout: null,
};

export function createHilSimulator({ seed = 42 } = {}) {
  let state = seed >>> 0;
  const next = () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 4294967296; };
  let failures = 0;
  return {
    describe: () => ({ adapter_id: 'hil-simulator', protocol: 'in-process', firmware_claim: 'none', capabilities: ['readTelemetry', 'proposeAction'] }),
    health: () => ({ reachable: failures === 0, consecutive_failures: failures }),
    readTelemetry({ station_id, bay_code, scenario = 'healthy', nowMs = Date.now() }) {
      const base = SCENARIOS[scenario];
      if (base === undefined) throw new Error(`Unknown HIL scenario: ${scenario}`);
      if (base === null) { failures++; throw Object.assign(new Error('HIL simulator dropout'), { code: 'ADAPTER_UNREACHABLE' }); }
      failures = 0;
      const jitter = () => Math.round((next() - 0.5) * 20) / 100;
      const sample = {
        station_id, bay_code,
        mains_voltage_v: base.mains_voltage_v + jitter(),
        mains_frequency_hz: base.mains_frequency_hz,
        output_voltage_v: base.output_voltage_v + jitter(),
        output_current_a: base.output_current_a + jitter(),
        ambient_temp_c: base.ambient_temp_c,
        pack_temp_c: base.pack_temp_c,
        error_code: base.error_code,
        network_status: base.network_status,
        observed_at: new Date(nowMs - base.age_ms).toISOString(),
        source: 'hil-simulator',
      };
      sample.raw_digest = crypto.createHash('sha256').update(JSON.stringify(sample)).digest('hex');
      return sample;
    },
    proposeAction(db, { kind, station_id, bay_code, incident_id = null }) {
      if (equipmentAdapterMode() !== 'hil-simulator') throw Object.assign(new Error('Equipment adapter is disabled.'), { statusCode: 403, code: 'EQUIPMENT_ADAPTER_DISABLED' });
      if (!['isolate_bay', 'restore_bay'].includes(kind)) throw new Error(`Unknown proposal kind: ${kind}`);
      const station = db.prepare('SELECT id,is_simulated FROM stations WHERE id=?').get(station_id);
      if (!station || station.is_simulated !== 1) throw Object.assign(new Error('Station not found or not simulated.'), { statusCode: 404, code: 'STATION_NOT_FOUND' });
      if (!db.prepare('SELECT bay_code FROM bays WHERE station_id=? AND bay_code=?').get(station_id, bay_code)) throw Object.assign(new Error('Bay not found.'), { statusCode: 400, code: 'INVALID_BAY' });
      const incident = incident_id ? db.prepare('SELECT id,state,station_id FROM incidents WHERE id=?').get(incident_id) : null;
      if (incident_id && (!incident || incident.station_id !== station_id)) throw Object.assign(new Error('Incident not found for station.'), { statusCode: 404, code: 'INCIDENT_NOT_FOUND' });
      const proposalId = generateId('prop');
      appendAuditEvent(db, {
        incidentId: incident_id, eventType: 'EQUIPMENT_ACTION_PROPOSED',
        fromState: incident?.state ?? null, toState: incident?.state ?? null, actorRole: 'system', actorName: 'Equipment Adapter',
        payload: { proposal_id: proposalId, kind, station_id, bay_code, status: 'PENDING_HUMAN_CONFIRMATION' },
      });
      return { proposal_id: proposalId, status: 'PENDING_HUMAN_CONFIRMATION' };
    },
  };
}

const FIELDS = ['mains_voltage_v', 'mains_frequency_hz', 'output_voltage_v', 'output_current_a', 'ambient_temp_c', 'pack_temp_c'];

export function ingestEquipmentTelemetry(db, sample, { nowMs = Date.now() } = {}) {
  if (equipmentAdapterMode() !== 'hil-simulator') {
    throw Object.assign(new Error('Equipment adapter is disabled.'), { statusCode: 403, code: 'EQUIPMENT_ADAPTER_DISABLED' });
  }
  if (!sample || sample.source !== 'hil-simulator') {
    throw Object.assign(new Error('Only hil-simulator telemetry is accepted; real equipment remains uncertified.'), { statusCode: 403, code: 'EQUIPMENT_SOURCE_DENIED' });
  }
  const BOUNDS = { mains_voltage_v: [0, 1000], mains_frequency_hz: [0, 100], output_voltage_v: [0, 200], output_current_a: [0, 500], ambient_temp_c: [-40, 100], pack_temp_c: [-40, 150] };
  for (const field of FIELDS) {
    if (typeof sample[field] !== 'number' || !Number.isFinite(sample[field]) || sample[field] < BOUNDS[field][0] || sample[field] > BOUNDS[field][1]) {
      throw Object.assign(new Error(`Invalid telemetry field: ${field}`), { statusCode: 400, code: 'EQUIPMENT_TELEMETRY_INVALID' });
    }
  }
  const observedMs = Date.parse(sample.observed_at);
  if (!Number.isFinite(observedMs) || new Date(observedMs).toISOString() !== sample.observed_at || observedMs > nowMs + 60000) {
    throw Object.assign(new Error('Invalid or future telemetry timestamp.'), { statusCode: 400, code: 'EQUIPMENT_TELEMETRY_INVALID' });
  }
  if (sample.error_code !== null && sample.error_code !== undefined && (typeof sample.error_code !== 'string' || sample.error_code.length > 64)) {
    throw Object.assign(new Error('Invalid error code.'), { statusCode: 400, code: 'EQUIPMENT_TELEMETRY_INVALID' });
  }
  const { raw_digest, ...digestInput } = sample;
  const recomputed = crypto.createHash('sha256').update(JSON.stringify(digestInput)).digest('hex');
  if (raw_digest !== recomputed) {
    throw Object.assign(new Error('Telemetry digest mismatch.'), { statusCode: 400, code: 'EQUIPMENT_TELEMETRY_INVALID' });
  }
  if (!['CONNECTED', 'INTERMITTENT', 'OFFLINE'].includes(sample.network_status)) {
    throw Object.assign(new Error('Invalid network status.'), { statusCode: 400, code: 'EQUIPMENT_TELEMETRY_INVALID' });
  }
  return withTransaction(db, () => {
    if (!verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) {
      throw Object.assign(new Error('Audit integrity check failed'), { statusCode: 409, code: 'AUDIT_CHAIN_INVALID' });
    }
    const station = db.prepare('SELECT id,is_simulated FROM stations WHERE id=?').get(sample.station_id);
    if (!station || station.is_simulated !== 1) {
      throw Object.assign(new Error('Station not found or not simulated.'), { statusCode: 404, code: 'STATION_NOT_FOUND' });
    }
    const bay = db.prepare('SELECT bay_code FROM bays WHERE station_id=? AND bay_code=?').get(sample.station_id, sample.bay_code);
    if (!bay) throw Object.assign(new Error('Bay not found.'), { statusCode: 400, code: 'INVALID_BAY' });
    const id = generateId('tel');
    db.prepare(`INSERT INTO telemetry_snapshots
      (id,station_id,bay_code,mains_voltage_v,mains_frequency_hz,output_voltage_v,output_current_a,ambient_temp_c,pack_temp_c,error_code,network_status,observed_at,is_simulated,provenance_source)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1,'hil-simulator')`)
      .run(id, sample.station_id, sample.bay_code, sample.mains_voltage_v, sample.mains_frequency_hz,
        sample.output_voltage_v, sample.output_current_a, sample.ambient_temp_c, sample.pack_temp_c,
        sample.error_code ?? null, sample.network_status, sample.observed_at);
    appendAuditEvent(db, {
      incidentId: null, eventType: 'EQUIPMENT_TELEMETRY_INGESTED', fromState: null, toState: null,
      actorRole: 'system', actorName: 'Equipment Adapter',
      payload: { telemetry_id: id, station_id: sample.station_id, bay_code: sample.bay_code, source: 'hil-simulator', raw_digest: sample.raw_digest || null },
    });
    return db.prepare('SELECT * FROM telemetry_snapshots WHERE id=?').get(id);
  });
}

export { CONFIG as _config };
