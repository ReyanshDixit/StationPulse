import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { TOOL_DEFINITIONS, invokeTool } from '../src/agent/tools.js';
import { runTriageOrchestration } from '../src/agent/orchestrator.js';
import { initDatabase, appendAuditEvent } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';

function createMemoryDb() {
  const db = initDatabase(':memory:');
  seedDatabase(db);
  return db;
}

describe('Bounded Agent Tools & Schema Enforcement', () => {
  test('TOOL_DEFINITIONS exposes all 7 bounded contract tools', () => {
    const names = TOOL_DEFINITIONS.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'find_driver_alternatives',
      'get_approved_checks',
      'prepare_technician_handoff',
      'read_station_telemetry',
      'record_check_result',
      'run_health_verification_check',
      'update_bay_availability',
    ]);
    for (const def of TOOL_DEFINITIONS) {
      assert.ok(['READ', 'WRITE_SIMULATED'].includes(def.sideEffect));
      assert.equal(typeof def.handler, 'function');
      assert.ok(def.inputSchema && typeof def.inputSchema === 'object');
    }
  });

  test('invokeTool rejects extra properties, missing required fields, and invalid enums while logging validation_ok = 0', () => {
    const db = createMemoryDb();
    try {
      const extraPropRes = invokeTool(db, {
        toolName: 'read_station_telemetry',
        incidentId: 'inc_seed_1001',
        input: { station_id: 'STN-NCR-01', unexpected_field: 'boom' },
      });
      assert.equal(extraPropRes.ok, false);
      assert.equal(extraPropRes.validation_ok, false);

      const missingReqRes = invokeTool(db, {
        toolName: 'get_approved_checks',
        incidentId: 'inc_seed_1001',
        input: {},
      });
      assert.equal(missingReqRes.ok, false);
      assert.equal(missingReqRes.validation_ok, false);

      const wrongEnumRes = invokeTool(db, {
        toolName: 'get_approved_checks',
        incidentId: 'inc_seed_1001',
        input: { category: 'INVALID_CATEGORY' },
      });
      assert.equal(wrongEnumRes.ok, false);
      assert.equal(wrongEnumRes.validation_ok, false);

      const invalidRows = db
        .prepare("SELECT tool_name, validation_ok FROM tool_invocations WHERE incident_id = 'inc_seed_1001' AND validation_ok = 0")
        .all();
      assert.equal(invalidRows.length, 3);

      const validRes = invokeTool(db, {
        toolName: 'get_approved_checks',
        incidentId: 'inc_seed_1001',
        input: { category: 'CONNECTOR_ISSUE' },
      });
      assert.equal(validRes.ok, true);
      assert.equal(validRes.validation_ok, true);
    } finally {
      db.close();
    }
  });

  test('update_bay_availability refuses restoration even with a caller supplied verification flag', () => {
    const db = createMemoryDb();
    try {
      const withoutFlag = invokeTool(db, {
        toolName: 'update_bay_availability',
        incidentId: 'inc_seed_1001',
        input: {
          station_id: 'STN-NCR-01',
          bay_ids: ['B2'],
          status: 'AVAILABLE',
          reason: 'Attempting unverified restore',
        },
      });
      assert.equal(withoutFlag.ok, false);

      const withFalse = invokeTool(db, {
        toolName: 'update_bay_availability',
        incidentId: 'inc_seed_1001',
        input: {
          station_id: 'STN-NCR-01',
          bay_ids: ['B2'],
          status: 'AVAILABLE',
          reason: 'Attempting restore with false flag',
          verification_passed: false,
        },
      });
      assert.equal(withFalse.ok, false);

      const stillDown = db.prepare("SELECT status FROM bays WHERE station_id = 'STN-NCR-01' AND bay_code = 'B2'").get();
      assert.equal(stillDown.status, 'UNAVAILABLE');

      const withTrue = invokeTool(db, {
        toolName: 'update_bay_availability',
        incidentId: 'inc_seed_1001',
        input: {
          station_id: 'STN-NCR-01',
          bay_ids: ['B2'],
          status: 'AVAILABLE',
          reason: 'Fresh verification check passed',
          verification_passed: true,
        },
      });
      assert.equal(withTrue.ok, false);

      const restored = db.prepare("SELECT status FROM bays WHERE station_id = 'STN-NCR-01' AND bay_code = 'B2'").get();
      assert.equal(restored.status, 'UNAVAILABLE');
    } finally {
      db.close();
    }
  });

  test('prepare_technician_handoff always creates DRAFT status and never auto-dispatches', () => {
    const db = createMemoryDb();
    try {
      const res = invokeTool(db, {
        toolName: 'prepare_technician_handoff',
        incidentId: 'inc_seed_1001',
        input: {
          incident_id: 'inc_seed_1001',
          priority: 'P2_URGENT',
          reason: 'Connector fault persisted after guided checks',
          required_skills: ['Bay connector replacement'],
          safety_precautions: ['Isolate bay switch before inspection'],
        },
      });
      assert.equal(res.ok, true);

      const row = db
        .prepare("SELECT status, assigned_tech_name, priority FROM handoffs WHERE incident_id = 'inc_seed_1001' ORDER BY created_at DESC LIMIT 1")
        .get();
      assert.ok(row);
      assert.equal(row.status, 'DRAFT');
      assert.equal(row.assigned_tech_name, null);
      assert.equal(row.priority, 'P2_URGENT');
    } finally {
      db.close();
    }
  });

  test('find_driver_alternatives excludes origin, counts ready batteries, and surfaces freshness status', () => {
    const db = createMemoryDb();
    try {
      // Make STN-NCR-05 telemetry stale (45 min old)
      const staleIso = new Date(Date.now() - 45 * 60 * 1000).toISOString();
      db.prepare('DELETE FROM telemetry_snapshots WHERE station_id = ?').run('STN-NCR-05');
      db.prepare(`
        INSERT INTO telemetry_snapshots
          (id, station_id, bay_code, mains_voltage_v, mains_frequency_hz, output_voltage_v, output_current_a, ambient_temp_c, pack_temp_c, error_code, network_status, observed_at, is_simulated)
        VALUES ('tel_stale_05', 'STN-NCR-05', 'B1', 231.0, 50.0, 58.0, 14.0, 28.0, 29.0, NULL, 'CONNECTED', ?, 1)
      `).run(staleIso);

      const res = invokeTool(db, {
        toolName: 'find_driver_alternatives',
        input: { origin_station_id: 'STN-NCR-01', min_charged_batteries: 1 },
      });
      assert.equal(res.ok, true);
      const list = Array.isArray(res.output) ? res.output : res.output.alternatives;
      assert.ok(Array.isArray(list) && list.length > 0);

      for (const alt of list) {
        const id = alt.station_id || alt.id;
        assert.notEqual(id, 'STN-NCR-01');
        const readyCount = alt.ready_batteries_count ?? alt.ready_batteries;
        assert.equal(typeof readyCount, 'number');
        assert.ok(readyCount >= 1);
        assert.equal(typeof alt.telemetry_fresh, 'boolean');
      }

      const staleAlt = list.find((a) => (a.station_id || a.id) === 'STN-NCR-05');
      if (staleAlt) {
        assert.equal(staleAlt.telemetry_fresh, false);
      }
    } finally {
      db.close();
    }
  });
});

describe('Offline Deterministic Orchestrator', () => {
  test('runTriageOrchestration routes safe connector issue to GUIDED_CHECKS', async () => {
    const db = createMemoryDb();
    try {
      const nowIso = new Date().toISOString();
      const incId = 'inc_orch_safe';
      db.prepare(`INSERT INTO telemetry_snapshots
        SELECT 'tel_exact_b2','STN-NCR-04','B2',mains_voltage_v,mains_frequency_hz,output_voltage_v,output_current_a,ambient_temp_c,pack_temp_c,error_code,network_status,observed_at,is_simulated,provenance_source
        FROM telemetry_snapshots WHERE id='tel_seed_04'`).run();

      db.prepare(`
        INSERT INTO incidents (
          id, code, station_id, affected_bay_ids_json, category, severity, state,
          title, description, symptoms_json, reporter_role, reporter_name, created_at, updated_at
        ) VALUES (?, 'INC-2001', 'STN-NCR-04', '["B2"]', 'CONNECTOR_ISSUE', 'MEDIUM', 'REPORTED',
          'Bay B2 loose plug during swap',
          'Charger LED blinking amber and current dropped on Bay B2. No smell, smoke, or damage.',
          '["amber_blink","no_current"]', 'partner', 'Neha Sharma', ?, ?)
      `).run(incId, nowIso, nowIso);

      appendAuditEvent(db,{incidentId:incId,eventType:'INCIDENT_CREATED',fromState:null,toState:'REPORTED',actorRole:'partner',actorName:'Synthetic fixture',createdAt:nowIso});
      const result = await runTriageOrchestration(db, incId);
      assert.equal(result.incident_id, incId);
      assert.equal(result.engine, 'deterministic-fallback');
      assert.equal(result.next_state, 'GUIDED_CHECKS');
      assert.equal(result.safety_result.hasHazard, false);

      const updated = db.prepare('SELECT state, safety_locked FROM incidents WHERE id = ?').get(incId);
      assert.equal(updated.state, 'GUIDED_CHECKS');
      assert.equal(updated.safety_locked, 0);

      const runs = db.prepare('SELECT COUNT(*) AS count FROM agent_runs WHERE incident_id = ?').get(incId).count;
      assert.ok(runs >= 2);
    } finally {
      db.close();
    }
  });

  test('runTriageOrchestration escalates and safety-locks hazardous burnt odor report', async () => {
    const db = createMemoryDb();
    try {
      const nowIso = new Date().toISOString();
      const incId = 'inc_orch_hazard';
      db.prepare(`
        INSERT INTO incidents (
          id, code, station_id, affected_bay_ids_json, category, severity, state,
          title, description, symptoms_json, reporter_role, reporter_name, created_at, updated_at
        ) VALUES (?, 'INC-2002', 'STN-NCR-05', '["B2"]', 'THERMAL_ALERT', 'CRITICAL', 'REPORTED',
          'Burnt odor and light smoke from Bay B2',
          'Partner reported burnt plastic odor and smoke near the charger bay. Everyone stepped back.',
          '["burnt_odor","smoke"]', 'partner', 'Rohan Verma', ?, ?)
      `).run(incId, nowIso, nowIso);

      appendAuditEvent(db,{incidentId:incId,eventType:'INCIDENT_CREATED',fromState:null,toState:'REPORTED',actorRole:'partner',actorName:'Synthetic fixture',createdAt:nowIso});
      const result = await runTriageOrchestration(db, incId);
      assert.equal(result.incident_id, incId);
      assert.equal(result.engine, 'deterministic-fallback');
      assert.equal(result.next_state, 'ESCALATED');
      assert.equal(result.safety_result.hasHazard, true);
      assert.equal(result.safety_result.safetyLock, true);

      const updated = db.prepare('SELECT state, safety_locked FROM incidents WHERE id = ?').get(incId);
      assert.equal(updated.state, 'ESCALATED');
      assert.equal(updated.safety_locked, 1);

      const handoff = db
        .prepare('SELECT status FROM handoffs WHERE incident_id = ? ORDER BY created_at DESC LIMIT 1')
        .get(incId);
      assert.ok(handoff, 'Expected a draft handoff to be created on safety escalation');
      assert.equal(handoff.status, 'DRAFT');
    } finally {
      db.close();
    }
  });
});
