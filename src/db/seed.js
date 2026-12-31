import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { CONFIG } from '../config.js';
import { assertOutsidePublicPath } from '../shared/local-path-policy.js';
import { assertSimulationStorage } from '../shared/organization-storage.js';
import { initDatabase, appendAuditEvent, refreshStationStatus, safeJsonParse, verifyAuditChain, verifyAuditHistory, withTransaction, withVerificationInsertPermit } from './database.js';

function isoMinutesAgo(mins, base = Date.now()) {
  return new Date(base - mins * 60 * 1000).toISOString();
}

const ORGANIZATION_EVENT='ORGANIZATION_STORAGE_INITIALIZED';
const ORGANIZATION_EVENT_ID='evt_organization_storage_initialized';
const ORGANIZATION_PAYLOAD=JSON.stringify({mode:'organization',synthetic:true});
const provenanceError=()=>Object.assign(new Error('Organization storage provenance does not match the configured mode; retain the database without modification.'),{code:'ORGANIZATION_STORAGE_PROVENANCE'});

const SEED_TABLES=['stations','bays','batteries','telemetry_snapshots','incidents','evidence','check_executions','verification_checks','human_confirmations','handoffs','agent_runs','tool_invocations','audit_events'];
const SEED_STATIONS=['STN-NCR-01','STN-NCR-02','STN-NCR-03','STN-NCR-04','STN-NCR-05'];
const SEED_SCENARIOS=[['inc_seed_1001','INC-1001','STN-NCR-01'],['inc_seed_1002','INC-1002','STN-NCR-02'],['inc_seed_1003','INC-1003','STN-NCR-03']];
export const GENERATION_PREFIX='stationpulse-generation-';
export const GENERATION_LIMIT=16;
const GENERATION_NAME=/^stationpulse-generation-[A-Za-z0-9]{6}$/;

function validateReferenceTime(now) {
  if(!Number.isSafeInteger(now)||![now-120*60000,now+11*60000].every(ms=>Number.isFinite(new Date(ms).getTime())&&/^\d{4}-/.test(new Date(ms).toISOString()))) throw new Error('Seed reference time must be a valid integer epoch in milliseconds');
}

function validateSeededGeneration(db) {
  const invalid=()=>{throw new Error('Existing simulation generation is partial or invalid; retain it and create a new isolated generation');};
  const audit=verifyAuditChain(db),history=verifyAuditHistory(db);
  if(!audit.valid||!history.valid||db.prepare('PRAGMA foreign_key_check').get()) invalid();
  const provenance=db.prepare('SELECT seq,event_id,incident_id,from_state,to_state,actor_role,actor_name,payload_json FROM audit_events WHERE event_type=? LIMIT 2').all(ORGANIZATION_EVENT);
  if(CONFIG.MODE==='organization') {
    const row=provenance[0];
    if(provenance.length!==1||row.seq!==16||row.event_id!==ORGANIZATION_EVENT_ID||row.incident_id!==null||row.from_state!==null||row.to_state!==null||row.actor_role!=='system'||row.actor_name!=='Organization Storage'||row.payload_json!==ORGANIZATION_PAYLOAD) throw provenanceError();
  }else if(provenance.length)throw provenanceError();
  const first=db.prepare('SELECT event_type,incident_id,payload_json FROM audit_events WHERE seq=1').get();
  const marker=safeJsonParse(first?.payload_json,{});
  if(first?.event_type!=='SYSTEM_SEEDED'||first.incident_id!==null||marker?.stations!==SEED_STATIONS.length||JSON.stringify(marker?.scenarios)!==JSON.stringify(SEED_SCENARIOS.map(x=>x[1]))) invalid();
  for(const stationId of SEED_STATIONS){
    const station=db.prepare('SELECT id,is_simulated FROM stations WHERE id=?').get(stationId);
    if(!station||station.is_simulated!==1) invalid();
    for(let i=1;i<=4;i++) if(!db.prepare('SELECT id FROM bays WHERE id=? AND station_id=? AND bay_code=?').get(`${stationId}:B${i}`,stationId,`B${i}`)) invalid();
  }
  for(const [id,code,stationId] of SEED_SCENARIOS) if(!db.prepare('SELECT id FROM incidents WHERE id=? AND code=? AND station_id=?').get(id,code,stationId)) invalid();
  for(const [table,ids] of [
    ['telemetry_snapshots',['tel_seed_01','tel_seed_01_ok','tel_seed_02','tel_seed_03','tel_seed_04','tel_seed_05']],
    ['batteries',[...Array.from({length:20},(_,i)=>`BAT-${101+i}`),'BAT-901','BAT-902','BAT-903','BAT-904']],
    ['evidence',['ev_1001_1','ev_1001_2','ev_1002_1','ev_1002_2','ev_1002_3','ev_1003_repair']],
    ['check_executions',['chk_1003_1']],
    ['verification_checks',['ver_1003_stale','ver_1003_fail']],
    ['handoffs',['ho_seed_1002','ho_seed_1003']],
    ['agent_runs',['run_1001_triage','run_1001_driver','run_1002_esc','run_1003_ver']],
    ['tool_invocations',['ti_1001_1','ti_1001_2','ti_1001_3']]
  ]){
    const find=db.prepare(`SELECT id FROM ${table} WHERE id=?`);
    if(!ids.every(id=>find.get(id))) invalid();
  }
  return {stations:db.prepare('SELECT count(*) n FROM stations').get().n,incidents:db.prepare('SELECT count(*) n FROM incidents').get().n,audit_events:audit.total_events,audit_head_hash:audit.head_hash};
}

export function seedDatabase(db,{now=Date.now(),skipIfPopulated=true}={}) {
  validateReferenceTime(now);
  return withTransaction(db,()=>{
    const tables=db.prepare("SELECT name FROM sqlite_schema WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'").all().map(row=>row.name);
    if(tables.length!==SEED_TABLES.length||!SEED_TABLES.every(name=>tables.includes(name)))throw new Error('Simulation schema is partial or contains unrelated tables');
    const populated=SEED_TABLES.some(table=>Boolean(db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()));
    if(populated){
      const validated=validateSeededGeneration(db);
      if(!skipIfPopulated) throw new Error('Refusing to replace an existing valid simulation generation');
      return {seeded:false,reason:'already_populated',...validated};
    }
    withVerificationInsertPermit(db,()=>seedEmptyDatabase(db,now));
    if(CONFIG.MODE==='organization')appendAuditEvent(db,{eventId:ORGANIZATION_EVENT_ID,eventType:ORGANIZATION_EVENT,actorRole:'system',actorName:'Organization Storage',payload:JSON.parse(ORGANIZATION_PAYLOAD),createdAt:new Date(now).toISOString()});
    const validated=validateSeededGeneration(db);
    if(validated.stations!==5||validated.incidents!==3||validated.audit_events!==(CONFIG.MODE==='organization'?16:15)) throw new Error('Seed scenario count validation failed');
    return {seeded:true,...validated};
  });
}

function seedEmptyDatabase(db,now) {
  const ts = (minsAgo) => isoMinutesAgo(minsAgo, now);

  // 1. Seed 5 simulated EV swap stations (Delhi NCR corridor)
  const stations = [
    { id: 'STN-NCR-01', name: 'Sector 18 Noida Hub', area: 'Sector 18, Noida', city: 'NCR', lat: 28.5708, lng: 77.3260, total_bays: 4, swaps_per_bay_per_hour: 4 },
    { id: 'STN-NCR-02', name: 'Indirapuram Plaza', area: 'Ahinsa Khand 2, Ghaziabad', city: 'NCR', lat: 28.6415, lng: 77.3714, total_bays: 4, swaps_per_bay_per_hour: 4 },
    { id: 'STN-NCR-03', name: 'Vaishali Metro Annex', area: 'Sector 4, Vaishali', city: 'NCR', lat: 28.6499, lng: 77.3398, total_bays: 4, swaps_per_bay_per_hour: 4 },
    { id: 'STN-NCR-04', name: 'Mayur Vihar Phase 1', area: 'Pocket 4, East Delhi', city: 'NCR', lat: 28.6090, lng: 77.2945, total_bays: 4, swaps_per_bay_per_hour: 4 },
    { id: 'STN-NCR-05', name: 'Lajpat Nagar Market', area: 'Central Market, South Delhi', city: 'NCR', lat: 28.5677, lng: 77.2433, total_bays: 4, swaps_per_bay_per_hour: 4 },
  ];

  const insertStation = db.prepare(`
    INSERT INTO stations (id, name, area, city, lat, lng, total_bays, swaps_per_bay_per_hour, status, is_simulated, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ONLINE', 1, ?)
  `);
  const insertBay = db.prepare(`
    INSERT INTO bays (id, station_id, bay_code, status, charger_model, current_battery_id, status_reason, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertBattery = db.prepare(`
    INSERT INTO batteries (id, station_id, bay_code, serial, chemistry, soc_pct, soh_pct, cycle_count, temp_c, status, updated_at)
    VALUES (?, ?, ?, ?, 'LFP-48V', ?, ?, ?, ?, ?, ?)
  `);
  const insertTelemetry = db.prepare(`
    INSERT INTO telemetry_snapshots
      (id, station_id, bay_code, mains_voltage_v, mains_frequency_hz, output_voltage_v, output_current_a, ambient_temp_c, pack_temp_c, error_code, network_status, observed_at, is_simulated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `);

  let batCounter = 101;
  for (const st of stations) {
    insertStation.run(st.id, st.name, st.area, st.city, st.lat, st.lng, st.total_bays, st.swaps_per_bay_per_hour, ts(2));
    for (let i = 1; i <= st.total_bays; i++) {
      const bayCode = `B${i}`;
      const bayId = `${st.id}:${bayCode}`;
      const batId = `BAT-${batCounter++}`;
      const serial = `BS-LFP-${batCounter + 4000}`;

      // Default healthy configuration; incidents override specific bays below
      let bayStatus = 'AVAILABLE';
      let reason = null;
      let soc = i % 2 === 0 ? 96 : 92;
      let soh = 91 + (i % 7);
      let temp = 29.5 + (i * 0.4);
      let batStatus = 'READY';

      if (st.id === 'STN-NCR-01' && bayCode === 'B2') {
        bayStatus = 'UNAVAILABLE';
        reason = 'INC-1001: Charger stopped drawing current (ERR_CONNECTOR_SEAT_04)';
        soc = 41;
        batStatus = 'CHARGING';
      } else if (st.id === 'STN-NCR-02' && (bayCode === 'B1' || bayCode === 'B2')) {
        bayStatus = 'LOCKED_SAFETY';
        reason = 'INC-1002: Safety lock — burnt odor & thermal spike reported';
        soc = 52;
        soh = 84;
        temp = 49.2;
        batStatus = 'QUARANTINE';
      } else if (st.id === 'STN-NCR-03' && bayCode === 'B1') {
        bayStatus = 'UNAVAILABLE';
        reason = 'INC-1003: Verification failed (voltage sag at 54.1V post-repair)';
        soc = 63;
        soh = 87;
        temp = 36.8;
        batStatus = 'FAULTY';
      }

      insertBay.run(bayId, st.id, bayCode, bayStatus, 'SP-ChgPro-3kW', batId, reason, ts(2));
      insertBattery.run(batId, st.id, bayCode, serial, soc, soh, 140 + i * 35, temp, batStatus, ts(2));
    }
    refreshStationStatus(db, st.id, ts(2));
  }

  // Add extra READY spare batteries at backup stations for driver rerouting richness
  insertBattery.run('BAT-901', 'STN-NCR-04', null, 'BS-LFP-9901', 98, 95, 110, 28.4, 'READY', ts(1));
  insertBattery.run('BAT-902', 'STN-NCR-04', null, 'BS-LFP-9902', 94, 93, 185, 29.0, 'READY', ts(1));
  insertBattery.run('BAT-903', 'STN-NCR-05', null, 'BS-LFP-9903', 99, 96, 95, 27.8, 'READY', ts(1));
  insertBattery.run('BAT-904', 'STN-NCR-05', null, 'BS-LFP-9904', 95, 92, 210, 29.2, 'READY', ts(1));

  // Telemetry snapshots (fresh & scenario-accurate)
  insertTelemetry.run('tel_seed_01', 'STN-NCR-01', 'B2', 231.2, 50.0, 48.2, 0.2, 29.0, 31.4, 'ERR_CONNECTOR_SEAT_04', 'CONNECTED', ts(2));
  insertTelemetry.run('tel_seed_01_ok', 'STN-NCR-01', 'B1', 231.5, 50.0, 58.1, 14.2, 29.0, 31.0, null, 'CONNECTED', ts(1));
  insertTelemetry.run('tel_seed_02', 'STN-NCR-02', 'B1', 184.5, 49.4, 0.0, 0.0, 36.2, 49.2, 'ERR_THERMAL_OVERLOAD', 'INTERMITTENT', ts(3));
  insertTelemetry.run('tel_seed_03', 'STN-NCR-03', 'B1', 228.4, 50.0, 54.1, 4.3, 30.8, 36.8, 'ERR_CC_CV_DROPOUT', 'CONNECTED', ts(2));
  insertTelemetry.run('tel_seed_04', 'STN-NCR-04', 'B1', 230.8, 50.0, 58.2, 14.6, 28.1, 29.6, null, 'CONNECTED', ts(1));
  insertTelemetry.run('tel_seed_05', 'STN-NCR-05', 'B1', 232.0, 50.0, 58.0, 14.1, 27.9, 29.1, null, 'CONNECTED', ts(1));

  // ---------------------------------------------------------------------------
  // SCENARIO 1: Guided Resolution (INC-1001) — Safe non-invasive checks queued
  // ---------------------------------------------------------------------------
  const inc1Id = 'inc_seed_1001';
  const inc1Causes = [
    { cause: 'Loose or dusty external battery dock connector seating', confidence: 0.62, evidence: 'Output current dropped to 0.2A with ERR_CONNECTOR_SEAT_04 while mains voltage is stable at 231.2V.' },
    { cause: 'Charger bay pilot pin handshake timeout', confidence: 0.25, evidence: 'Adjacent bays B1/B3/B4 remain online and charging normally.' },
    { cause: 'Faulty single battery pack BMS rejecting charge', confidence: 0.13, evidence: 'Pack SOC stuck at 41%; testing one known-good pack isolates bay vs pack.' },
  ];
  const inc1Checks = ['CHK_LED_STATUS', 'CHK_VISUAL_CABLE_DEBRIS', 'CHK_RESEAT_CONNECTOR_OFF', 'CHK_TRY_KNOWN_GOOD_PACK'];
  const inc1Missing = ['What color/blink pattern is shown on Bay B2 front LED?', 'Is the adjacent Bay B1 display showing normal charging?'];

  db.prepare(`
    INSERT INTO incidents (
      id, code, station_id, affected_bay_ids_json, category, severity, state,
      title, description, symptoms_json, reporter_role, reporter_name,
      likely_causes_json, confidence, missing_info_questions_json, recommended_check_ids_json,
      safety_flags_json, safety_locked, affected_capacity_slots, duplicate_count,
      created_at, updated_at, first_response_at
    ) VALUES (?, 'INC-1001', 'STN-NCR-01', '["B2"]', 'CONNECTOR_ISSUE', 'MEDIUM', 'GUIDED_CHECKS',
      'Bay B2 stopped charging after morning swap rush',
      'Driver returned a pack at 41% SOC and placed it in Bay B2. Charger indicator blinked amber and current stays near zero. No smell, heat, or damage visible.',
      '["no_current","amber_blink","single_bay"]', 'partner', 'Rajesh Kumar',
      ?, 0.86, ?, ?, '[]', 0, 4, 0, ?, ?, ?)
  `).run(inc1Id, JSON.stringify(inc1Causes), JSON.stringify(inc1Missing), JSON.stringify(inc1Checks), ts(24), ts(20), ts(23));

  db.prepare(`INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at) VALUES (?, ?, 'FAULT_REPORT', 'partner', 'Rajesh Kumar', ?, ?, ?)`)
    .run('ev_1001_1', inc1Id, 'Initial partner report: Bay B2 stopped drawing charge; no heat or odor.', JSON.stringify({ affected_bays: ['B2'], telemetry_ref: 'tel_seed_01' }), ts(24));
  db.prepare(`INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at) VALUES (?, ?, 'TELEMETRY_REF', 'agent', 'StationPulse Orchestrator', ?, ?, ?)`)
    .run('ev_1001_2', inc1Id, 'Fresh telemetry snapshot read: mains 231.2V, output 48.2V / 0.2A, pack temp 31.4°C, ERR_CONNECTOR_SEAT_04.', JSON.stringify({ telemetry_id: 'tel_seed_01', fresh: true }), ts(23));

  db.prepare(`INSERT INTO agent_runs (id, incident_id, stream, engine, confidence, summary, structured_output_json, safety_verdict_json, duration_ms, created_at) VALUES (?, ?, 'triage', 'deterministic-fallback', 0.86, ?, ?, ?, 18, ?)`)
    .run('run_1001_triage', inc1Id, 'Low-risk single-bay connector seating fault detected with fresh safe telemetry; 4 approved non-invasive checks queued.', JSON.stringify({ likely_causes: inc1Causes, recommended_checks: inc1Checks, missing_info_questions: inc1Missing }), JSON.stringify({ safe: true, flags: [], gate: 'PASS' }), ts(23));
  db.prepare(`INSERT INTO agent_runs (id, incident_id, stream, engine, confidence, summary, structured_output_json, safety_verdict_json, duration_ms, created_at) VALUES (?, ?, 'driver_impact', 'deterministic-fallback', 0.94, ?, ?, ?, 11, ?)`)
    .run('run_1001_driver', inc1Id, 'Marked Bay B2 unavailable (4 swaps/hr sim capacity impacted). Rerouting drivers to Mayur Vihar Phase 1 (6 ready packs, ~9 min).', JSON.stringify({ affected_slots_per_hr: 4, top_alternative: 'STN-NCR-04' }), JSON.stringify({ safe: true, flags: [], gate: 'PASS' }), ts(22));

  db.prepare(`INSERT INTO tool_invocations (id, agent_run_id, incident_id, tool_name, input_json, output_json, validation_ok, duration_ms, created_at) VALUES (?, 'run_1001_triage', ?, 'read_station_telemetry', ?, ?, 1, 6, ?)`)
    .run('ti_1001_1', inc1Id, JSON.stringify({ station_id: 'STN-NCR-01', bay_id: 'B2' }), JSON.stringify({ error_code: 'ERR_CONNECTOR_SEAT_04', mains_voltage_v: 231.2, pack_temp_c: 31.4, fresh: true }), ts(23));
  db.prepare(`INSERT INTO tool_invocations (id, agent_run_id, incident_id, tool_name, input_json, output_json, validation_ok, duration_ms, created_at) VALUES (?, 'run_1001_triage', ?, 'get_approved_checks', ?, ?, 1, 3, ?)`)
    .run('ti_1001_2', inc1Id, JSON.stringify({ category: 'CONNECTOR_ISSUE' }), JSON.stringify({ check_ids: inc1Checks }), ts(23));
  db.prepare(`INSERT INTO tool_invocations (id, agent_run_id, incident_id, tool_name, input_json, output_json, validation_ok, duration_ms, created_at) VALUES (?, 'run_1001_driver', ?, 'update_bay_availability', ?, ?, 1, 4, ?)`)
    .run('ti_1001_3', inc1Id, JSON.stringify({ station_id: 'STN-NCR-01', bay_ids: ['B2'], status: 'UNAVAILABLE', reason: 'Connector seating fault under diagnosis' }), JSON.stringify({ updated: 1 }), ts(22));

  // ---------------------------------------------------------------------------
  // SCENARIO 2: Safety Escalation (INC-1002) — Locked, draft handoff awaiting Ops
  // ---------------------------------------------------------------------------
  const inc2Id = 'inc_seed_1002';
  const inc2Flags = [
    { code: 'SMOKE_OR_FIRE', severity: 'CRITICAL', message: 'Thermal/fire hazard reported (smoke, sparks, or burnt odor).' },
    { code: 'HIGH_TEMP_SPIKE', severity: 'CRITICAL', message: 'Simulated pack temperature 49.2°C exceeds 45.0°C safe limit.' },
    { code: 'LOW_MAINS_VOLTAGE', severity: 'HIGH', message: 'Mains voltage sag 184.5V below 195.0V threshold.' },
  ];
  const inc2Causes = [
    { cause: 'Internal junction box overheating / phase imbalance', confidence: 0.58, evidence: 'Burnt odor near wall junction box paired with 184.5V mains sag and repeated trip.' },
    { cause: 'Thermal runaway pre-warning on quarantined pack', confidence: 0.31, evidence: 'Bay B1 pack temperature spiked to 49.2°C.' },
  ];

  db.prepare(`
    INSERT INTO incidents (
      id, code, station_id, affected_bay_ids_json, category, severity, state,
      title, description, symptoms_json, reporter_role, reporter_name,
      likely_causes_json, confidence, missing_info_questions_json, recommended_check_ids_json,
      safety_flags_json, safety_locked, active_handoff_id, affected_capacity_slots, duplicate_count,
      created_at, updated_at, first_response_at
    ) VALUES (?, 'INC-1002', 'STN-NCR-02', '["B1","B2"]', 'THERMAL_ALERT', 'CRITICAL', 'ESCALATED',
      'Repeated mains trip and burnt odor near junction box',
      'After a brief grid fluctuation, Bays B1 and B2 went dark and the station partner noticed a burnt plastic smell near the distribution box. Partner stepped back and did not reset the MCB.',
      '["burnt_odor","mains_trip","overheat"]', 'partner', 'Sunita Verma',
      ?, 0.48, '["Confirm the simulated safety lock and human Ops review remain active."]', '[]',
      ?, 1, 'ho_seed_1002', 8, 1, ?, ?, ?)
  `).run(inc2Id, JSON.stringify(inc2Causes), JSON.stringify(inc2Flags), ts(42), ts(39), ts(41));

  const handoffDossier = {
    incident_code: 'INC-1002',
    station_name: 'Indirapuram Plaza (STN-NCR-02)',
    affected_bays: ['B1', 'B2'],
    safety_flags: inc2Flags,
    telemetry_snapshot: { id: 'tel_seed_02', mains_voltage_v: 184.5, pack_temp_c: 49.2, error_code: 'ERR_THERMAL_OVERLOAD' },
    attempted_checks: [],
    note: 'DRAFT ONLY — Human Ops approval required before technician dispatch. Guided partner checks blocked by external Safety Gate.',
  };

  db.prepare(`
    INSERT INTO handoffs (
      id, incident_id, priority, status, reason, required_skills_json, safety_precautions_json, dossier_json, created_at, updated_at
    ) VALUES ('ho_seed_1002', ?, 'P1_SAFETY', 'DRAFT',
      'Safety Gate triggered: burnt odor + 49.2°C pack temp + 184.5V mains sag. No partner hands-on checks allowed.',
      '["Simulated safety review","Human Ops coordination"]',
      '["Simulation only. No equipment action.","Human Ops review required."]',
      ?, ?, ?)
  `).run(inc2Id, JSON.stringify(handoffDossier), ts(40), ts(40));

  db.prepare(`INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at) VALUES (?, ?, 'FAULT_REPORT', 'partner', 'Sunita Verma', ?, ?, ?)`)
    .run('ev_1002_1', inc2Id, 'Partner reported burnt odor near junction box and tripped mains breaker.', JSON.stringify({ affected_bays: ['B1', 'B2'] }), ts(42));
  db.prepare(`INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at) VALUES (?, ?, 'SAFETY_LOCK', 'system', 'Safety Gate', ?, ?, ?)`)
    .run('ev_1002_2', inc2Id, 'External Safety Gate locked Bays B1 & B2 and blocked guided checks due to SMOKE_OR_FIRE and HIGH_TEMP_SPIKE.', JSON.stringify({ flags: inc2Flags }), ts(41));
  db.prepare(`INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at) VALUES (?, ?, 'DUPLICATE_REPORT', 'driver', 'Amit Sharma', ?, ?, ?)`)
    .run('ev_1002_3', inc2Id, 'Duplicate report merged: Driver noted Indirapuram Plaza Bays B1/B2 unavailable at 07:12.', JSON.stringify({ merged: true }), ts(35));

  db.prepare(`INSERT INTO agent_runs (id, incident_id, stream, engine, confidence, summary, structured_output_json, safety_verdict_json, duration_ms, created_at) VALUES (?, ?, 'escalation', 'deterministic-fallback', 0.48, ?, ?, ?, 15, ?)`)
    .run('run_1002_esc', inc2Id, 'Immediate P1 safety escalation prepared (DRAFT handoff). Human ops must review and assign technician.', JSON.stringify({ handoff_id: 'ho_seed_1002', priority: 'P1_SAFETY', auto_dispatched: false }), JSON.stringify({ safe: false, flags: inc2Flags, gate: 'BLOCK_GUIDED_CHECKS_ESCALATE' }), ts(40));

  // ---------------------------------------------------------------------------
  // SCENARIO 3: Failed Verification (INC-1003) — Repair logged, stale PASS + fresh FAIL
  // ---------------------------------------------------------------------------
  const inc3Id = 'inc_seed_1003';
  const inc3Causes = [
    { cause: 'Degraded power relay or CC/CV regulator drooping under load', confidence: 0.74, evidence: 'Post-repair verification check still sagged to 54.1V / 4.3A during charge cycle.' },
    { cause: 'Airflow restriction causing early current throttling', confidence: 0.26, evidence: 'Pack temp elevated to 36.8°C despite fan filter replacement.' },
  ];

  db.prepare(`
    INSERT INTO incidents (
      id, code, station_id, affected_bay_ids_json, category, severity, state,
      title, description, symptoms_json, reporter_role, reporter_name,
      likely_causes_json, confidence, missing_info_questions_json, recommended_check_ids_json,
      safety_flags_json, safety_locked, active_handoff_id, affected_capacity_slots, duplicate_count,
      created_at, updated_at, first_response_at
    ) VALUES (?, 'INC-1003', 'STN-NCR-03', '["B1"]', 'BATTERY_NOT_CHARGING', 'HIGH', 'IN_REPAIR',
      'Battery fails to reach full charge — verification failed post-repair',
      'Batteries in Bay B1 stall near 60% SOC with ERR_CC_CV_DROPOUT. Technician replaced fan filter and relay, but the fresh verification check FAILED voltage stability — closure gate is keeping this case OPEN.',
      '["stalls_at_60_soc","voltage_sag","failed_verification"]', 'partner', 'Vikram Patel',
      ?, 0.74, '[]', '["CHK_VENT_CLEARANCE","CHK_TRY_KNOWN_GOOD_PACK"]',
      '[]', 0, 'ho_seed_1003', 4, 0, ?, ?, ?)
  `).run(inc3Id, JSON.stringify(inc3Causes), ts(115), ts(4), ts(112));

  db.prepare(`
    INSERT INTO handoffs (
      id, incident_id, priority, status, reason, required_skills_json, safety_precautions_json, dossier_json,
      assigned_tech_name, assigned_by, eta_minutes, created_at, assigned_at, updated_at
    ) VALUES ('ho_seed_1003', ?, 'P2_URGENT', 'IN_PROGRESS',
      'Persistent ERR_CC_CV_DROPOUT on Bay B1 after guided checks.',
      '["Simulated repair evidence review","Synthetic verification review"]',
      '["Simulation only. No equipment action.","Preserve verification gate."]',
      ?, 'Arjun Mehta', 'Priya Nair (Ops)', 25, ?, ?, ?)
  `).run(inc3Id, JSON.stringify({ incident_code: 'INC-1003', station_name: 'Vaishali Metro Annex', affected_bays: ['B1'] }), ts(95), ts(90), ts(4));

  db.prepare(`INSERT INTO check_executions (id, incident_id, check_id, title, instruction, outcome, actor_role, actor_name, note, observed_at) VALUES (?, ?, 'CHK_TRY_KNOWN_GOOD_PACK', 'Test bay with one known-good ambient battery pack', 'Record synthetic check outcome only. No equipment action.', 'FAIL', 'partner', 'Vikram Patel', 'Known-good pack also stalled at 4.3A.', ?)`)
    .run('chk_1003_1', inc3Id, ts(100));

  db.prepare(`INSERT INTO evidence (id, incident_id, type, actor_role, actor_name, summary, payload_json, created_at) VALUES (?, ?, 'REPAIR_LOG', 'technician', 'Arjun Mehta', ?, ?, ?)`)
    .run('ev_1003_repair', inc3Id, 'Replaced bay B1 cooling fan filter and power relay; ran initial bench power-on.', JSON.stringify({ parts_replaced: ['Fan Filter FF-48', 'Power Relay 30A'], photo_ref: 'sim://repair-b1-relay.jpg', phase: 'COMPLETED', ready_for_verification: true, affected_bay_ids: ['B1'] }), ts(18));

  // STALE PASSING CHECK (45 min ago — older than repair AND outside 15 min freshness SLA!)
  db.prepare(`
    INSERT INTO verification_checks (
      id, incident_id, station_id, bay_ids_json, health_ok, charge_cycle_ok, soh_ok,
      voltage_v, current_a, temp_c, result, failure_reasons_json, performed_by_role, performed_by_name,
      note, is_simulated, observed_at, expires_at
    ) VALUES ('ver_1003_stale', ?, 'STN-NCR-03', '["B1"]', 1, 1, 1, 58.1, 13.8, 31.2, 'PASS', '[]',
      'technician', 'Arjun Mehta', 'Stale pre-repair check from 45 min ago — MUST NOT allow closure.', 1, ?, ?)
  `).run(inc3Id, ts(45), ts(30));

  // FRESH FAILED CHECK (4 min ago — proves closure gate rejects closure!)
  db.prepare(`
    INSERT INTO verification_checks (
      id, incident_id, station_id, bay_ids_json, health_ok, charge_cycle_ok, soh_ok,
      voltage_v, current_a, temp_c, result, failure_reasons_json, performed_by_role, performed_by_name,
      note, is_simulated, observed_at, expires_at
    ) VALUES ('ver_1003_fail', ?, 'STN-NCR-03', '["B1"]', 1, 0, 1, 54.1, 4.3, 36.8, 'FAIL',
      '["Charge voltage 54.1V below minimum 56.0V","Charge current 4.3A below minimum 8.0A"]',
      'agent', 'Verification Stream', 'Automated simulated post-repair health/charge check FAILED; incident kept OPEN in IN_REPAIR.', 1, ?, ?)
  `).run(inc3Id, ts(4), isoMinutesAgo(-11, now));

  db.prepare(`INSERT INTO agent_runs (id, incident_id, stream, engine, confidence, summary, structured_output_json, safety_verdict_json, duration_ms, created_at) VALUES (?, ?, 'verification', 'deterministic-fallback', 0.91, ?, ?, ?, 14, ?)`)
    .run('run_1003_ver', inc3Id, 'Verification FAILED (54.1V / 4.3A). Closure Gate rejected transition to VERIFIED/CLOSED and returned case to IN_REPAIR.', JSON.stringify({ check_id: 'ver_1003_fail', result: 'FAIL', stale_check_ignored: 'ver_1003_stale' }), JSON.stringify({ safe: true, gate: 'BLOCK_CLOSURE_FAILED_CHECK' }), ts(4));

  // Append-only hash-chained audit history for all seeded scenarios
  const seedAudit = [
    { incidentId: null, eventType: 'SYSTEM_SEEDED', fromState: null, toState: null, actorRole: 'system', actorName: 'StationPulse Seed', payload: { stations: 5, scenarios: ['INC-1001', 'INC-1002', 'INC-1003'] }, createdAt: ts(120) },
    { incidentId: inc3Id, eventType: 'INCIDENT_CREATED', fromState: null, toState: 'REPORTED', actorRole: 'partner', actorName: 'Vikram Patel', payload: { code: 'INC-1003', station_id: 'STN-NCR-03', bays: ['B1'] }, createdAt: ts(115) },
    { incidentId: inc3Id, eventType: 'STATE_CHANGED', fromState: 'REPORTED', toState: 'TRIAGING', actorRole: 'agent', actorName: 'Triage Stream', payload: { reason: 'Start triage' }, createdAt: ts(113) },
    { incidentId: inc3Id, eventType: 'STATE_CHANGED', fromState: 'TRIAGING', toState: 'GUIDED_CHECKS', actorRole: 'agent', actorName: 'Triage Stream', payload: { reason: 'Non-invasive battery swap check queued' }, createdAt: ts(112) },
    { incidentId: inc3Id, eventType: 'STATE_CHANGED', fromState: 'GUIDED_CHECKS', toState: 'ESCALATED', actorRole: 'agent', actorName: 'Diagnostics Stream', payload: { reason: 'Known-good pack also failed charge check' }, createdAt: ts(98) },
    { incidentId: inc3Id, eventType: 'TECH_ASSIGNED', fromState: 'ESCALATED', toState: 'TECH_ASSIGNED', actorRole: 'ops', actorName: 'Priya Nair (Ops)', payload: { technician: 'Arjun Mehta', eta_minutes: 25 }, createdAt: ts(90) },
    { incidentId: inc3Id, eventType: 'STATE_CHANGED', fromState: 'TECH_ASSIGNED', toState: 'IN_REPAIR', actorRole: 'technician', actorName: 'Arjun Mehta', payload: { note: 'On-site inspection started' }, createdAt: ts(60) },
    { incidentId: inc3Id, eventType: 'REPAIR_LOGGED', fromState: 'IN_REPAIR', toState: 'VERIFYING', actorRole: 'technician', actorName: 'Arjun Mehta', payload: { parts: ['Fan Filter FF-48', 'Power Relay 30A'] }, createdAt: ts(18) },
    { incidentId: inc3Id, eventType: 'VERIFICATION_FAILED', fromState: 'VERIFYING', toState: 'IN_REPAIR', actorRole: 'system', actorName: 'Closure Gate', payload: { check_id: 'ver_1003_fail', reasons: ['Voltage 54.1V < 56.0V', 'Current 4.3A < 8.0A'] }, createdAt: ts(4) },

    { incidentId: inc2Id, eventType: 'INCIDENT_CREATED', fromState: null, toState: 'REPORTED', actorRole: 'partner', actorName: 'Sunita Verma', payload: { code: 'INC-1002', station_id: 'STN-NCR-02', bays: ['B1', 'B2'] }, createdAt: ts(42) },
    { incidentId: inc2Id, eventType: 'SAFETY_ESCALATION', fromState: 'REPORTED', toState: 'ESCALATED', actorRole: 'system', actorName: 'Safety Gate', payload: { flags: ['SMOKE_OR_FIRE', 'HIGH_TEMP_SPIKE', 'LOW_MAINS_VOLTAGE'], auto_dispatched: false }, createdAt: ts(41) },
    { incidentId: inc2Id, eventType: 'DUPLICATE_REPORT_LINKED', fromState: 'ESCALATED', toState: 'ESCALATED', actorRole: 'driver', actorName: 'Amit Sharma', payload: { note: 'Merged duplicate unavailability report' }, createdAt: ts(35) },

    { incidentId: inc1Id, eventType: 'INCIDENT_CREATED', fromState: null, toState: 'REPORTED', actorRole: 'partner', actorName: 'Rajesh Kumar', payload: { code: 'INC-1001', station_id: 'STN-NCR-01', bays: ['B2'] }, createdAt: ts(24) },
    { incidentId: inc1Id, eventType: 'STATE_CHANGED', fromState: 'REPORTED', toState: 'TRIAGING', actorRole: 'agent', actorName: 'Triage Stream', payload: { telemetry_id: 'tel_seed_01' }, createdAt: ts(23) },
    { incidentId: inc1Id, eventType: 'STATE_CHANGED', fromState: 'TRIAGING', toState: 'GUIDED_CHECKS', actorRole: 'agent', actorName: 'Diagnostics Stream', payload: { check_ids: inc1Checks, confidence: 0.86 }, createdAt: ts(22) },
  ];

  for (const [index,ev] of seedAudit.entries()) {
    appendAuditEvent(db,{...ev,eventId:`evt_seed_${String(index+1).padStart(3,'0')}`});
  }
}

function existingPath(file) {
  try {return fs.lstatSync(file);} catch(err) {if(err.code==='ENOENT')return null;throw err;}
}

function schemaObjects(db) {
  return db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
}

export function preflightSeedTarget(dbPath=CONFIG.DB_PATH) {
  if(typeof dbPath!=='string'||!dbPath.trim())throw new Error('A valid simulation database path is required');
  if(dbPath===':memory:')return {db_path:dbPath,exists:false,result:null};
  assertOutsidePublicPath(dbPath,CONFIG.PUBLIC_DIR,'Simulation database');
  if(CONFIG.MODE==='simulation')assertSimulationStorage(dbPath);
  const resolved=path.resolve(dbPath),stat=existingPath(resolved);
  if(!stat)return {db_path:resolved,exists:false,result:null};
  if(!stat.isFile()||stat.nlink!==1)throw new Error('Configured simulation path is not an ordinary database file with one link');
  let readonly,referenceDb;
  try {
    readonly=new DatabaseSync(resolved,{readOnly:true});
    const objects=schemaObjects(readonly);
    if(!objects.length)throw new Error('Existing empty database has no StationPulse schema');
    referenceDb=initDatabase(':memory:');
    if(JSON.stringify(objects)!==JSON.stringify(schemaObjects(referenceDb))) throw new Error('Incomplete or unrelated SQLite schema');
    const populated=SEED_TABLES.some(table=>Boolean(readonly.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()));
    const result=populated?{seeded:false,reason:'already_populated',...validateSeededGeneration(readonly)}:null;
    return {db_path:resolved,exists:true,dev:stat.dev,ino:stat.ino,result};
  } catch(err) {
    if(err.code==='ORGANIZATION_STORAGE_PROVENANCE')throw err;
    throw new Error('Configured simulation database is partial or invalid, or contains an unrelated schema; existing file was not opened for writing',{cause:err});
  } finally {
    if(referenceDb)referenceDb.close();
    if(readonly)readonly.close();
  }
}

export function assertSeedTargetUnchanged(preflight) {
  if(preflight.db_path===':memory:')return;
  const current=existingPath(preflight.db_path);
  if((!preflight.exists&&current)||(preflight.exists&&(!current?.isFile()||current.nlink!==1||current.dev!==preflight.dev||current.ino!==preflight.ino))) throw new Error('Configured database changed after preflight; retry without modifying it');
}

function ownedGenerationDirectory(directory) {
  if(!GENERATION_NAME.test(path.basename(directory)))return false;
  const directoryStat=existingPath(directory);
  if(!directoryStat?.isDirectory())return false;
  const fileStat=existingPath(path.join(directory,'stationpulse.db'));
  if(!fileStat?.isFile()||fileStat.nlink!==1)return false;
  if(typeof process.getuid==='function'){
    const uid=process.getuid();
    if(directoryStat.uid!==uid||fileStat.uid!==uid||(directoryStat.mode&0o777)!==0o700||(fileStat.mode&0o777)!==0o600)return false;
  }
  return true;
}

export function generationBase(canonicalFile) {
  let base=path.dirname(canonicalFile);
  if(path.basename(canonicalFile)!=='stationpulse.db')return base;
  while(ownedGenerationDirectory(base))base=path.dirname(base);
  return base;
}

export function retainedGenerationCount(base) {
  let count=0;
  const pending=[base];
  while(pending.length&&count<GENERATION_LIMIT){
    const parent=pending.pop();
    for(const entry of fs.readdirSync(parent,{withFileTypes:true})){
      if(!entry.isDirectory()||!entry.name.startsWith(GENERATION_PREFIX))continue;
      count++;
      if(count>=GENERATION_LIMIT)return count;
      const directory=path.join(parent,entry.name);
      if(ownedGenerationDirectory(directory))pending.push(directory);
    }
  }
  return count;
}

export function createFreshDemoGeneration(dbPath=CONFIG.DB_PATH,{now=Date.now()}={}) {
  if(CONFIG.MODE!=='simulation')throw new Error('Organization storage cannot be used by the demo or reset launcher');
  validateReferenceTime(now);
  if(typeof dbPath!=='string'||!dbPath.trim()||dbPath===':memory:')throw new Error('A disk simulation path is required for a new generation');
  assertSimulationStorage(dbPath);
  assertOutsidePublicPath(dbPath,CONFIG.PUBLIC_DIR,'Simulation database');
  const absolute=path.resolve(dbPath);
  fs.mkdirSync(path.dirname(absolute),{recursive:true});
  const previous=path.join(fs.realpathSync(path.dirname(absolute)),path.basename(absolute));
  const previousStat=existingPath(previous);
  if(previousStat&&!previousStat.isFile())throw new Error('Configured simulation path is not an ordinary database file');
  const base=generationBase(previous);
  const retained=retainedGenerationCount(base);
  if(retained>=GENERATION_LIMIT)throw new Error('Generation retention limit reached; preserve existing history before starting another database');
  const directory=fs.mkdtempSync(path.join(base,GENERATION_PREFIX));
  fs.chmodSync(directory,0o700);
  const file=path.join(directory,'stationpulse.db');
  let db;
  try {
    db=initDatabase(file);
    fs.chmodSync(file,0o600);
    const seeded=seedDatabase(db,{now,skipIfPopulated:false});
    db.close();db=null;
    return {ok:true,mode:'reset+seed',db_path:file,generation_id:path.basename(directory),previous_db_path:previous,previous_db_exists:Boolean(previousStat),previous_audit_status:previousStat?'not_opened':'not_present',history_preserved:true,...seeded};
  } catch(err) {
    throw new Error(`New generation could not be initialized at ${file}; its directory is retained for inspection and existing history was not modified`,{cause:err});
  } finally {if(db)db.close();}
}

const isCli=process.argv[1]&&fileURLToPath(import.meta.url)===path.resolve(process.argv[1]);
if(isCli) {
  let db;
  const args=process.argv.slice(2),reset=args.length===1&&args[0]==='--reset';
  try {
    if(CONFIG.MODE!=='simulation') throw new Error('Organization storage cannot be seeded or reset through simulation commands');
    if(args.length&&!reset) throw new Error('Usage: npm run seed or npm run reset (no extra arguments)');
    if(reset) console.log(JSON.stringify(createFreshDemoGeneration(),null,2));
    else {
      const preflight=preflightSeedTarget();
      assertSeedTargetUnchanged(preflight);
      let result=preflight.result;
      if(!result){db=initDatabase(preflight.db_path);result=seedDatabase(db);}
      console.log(JSON.stringify({ok:true,mode:'seed',db_path:preflight.db_path,...result},null,2));
    }
  } catch(err) {
    console.error(JSON.stringify({ok:false,mode:reset?'reset+seed':'seed',error:err.message}));
    process.exitCode=1;
  } finally {if(db)db.close();}
}
