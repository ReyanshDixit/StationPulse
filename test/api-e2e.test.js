import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../src/server/app.js';
import { initDatabase } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { CONFIG } from '../src/config.js';
CONFIG.DEMO_MODE = true;

async function withTestServer(fn) {
  const db = initDatabase(':memory:');
  seedDatabase(db);
  const server = http.createServer(createApp({ db }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn({ baseUrl, db });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
}

async function apiJson(baseUrl, method, path, body = undefined) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json' },
  };
  if (body !== undefined) {
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${path}`, opts);
  const json = await res.json();
  return { status: res.status, json };
}

describe('StationPulse REST API End-to-End', () => {
  test('serves health, dashboard, stations, alternatives, and audit verification', async () => {
    await withTestServer(async ({ baseUrl }) => {
      const health = await apiJson(baseUrl, 'GET', '/api/health');
      assert.equal(health.status, 200);
      assert.equal(health.json.ok, true);
      assert.equal(health.json.data.status, 'ok');
      assert.equal(health.json.data.mode, 'simulation');
      assert.equal(health.json.data.audit_chain.valid, true);

      const dashboard = await apiJson(baseUrl, 'GET', '/api/dashboard');
      assert.equal(dashboard.status, 200);
      assert.equal(dashboard.json.ok, true);
      assert.equal(dashboard.json.data.kpis.active_incidents, 3);
      assert.equal(dashboard.json.data.kpis.critical_escalated, 1);
      assert.equal(dashboard.json.data.kpis.audit_chain_valid, true);

      const stations = await apiJson(baseUrl, 'GET', '/api/stations');
      assert.equal(stations.status, 200);
      assert.equal(stations.json.ok, true);
      assert.equal(stations.json.data.length, 5);
      for (const st of stations.json.data) {
        assert.ok(Array.isArray(st.bays) && st.bays.length === 4);
        assert.equal(typeof st.telemetry_fresh, 'boolean');
        assert.equal(typeof st.ready_batteries_count, 'number');
      }

      const alts = await apiJson(baseUrl, 'GET', '/api/stations/STN-NCR-01/alternatives');
      assert.equal(alts.status, 200);
      assert.equal(alts.json.ok, true);
      const list = Array.isArray(alts.json.data) ? alts.json.data : alts.json.data.alternatives;
      assert.ok(Array.isArray(list) && list.length > 0);
      for (const alt of list) {
        assert.notEqual(alt.station_id || alt.id, 'STN-NCR-01');
      }

      const auditVerify = await apiJson(baseUrl, 'GET', '/api/audit/verify');
      assert.equal(auditVerify.status, 200);
      assert.equal(auditVerify.json.ok, true);
      assert.equal(auditVerify.json.data.valid, true);
    });
  });

  test('deduplicates repeated fault report for same station, bay, and category', async () => {
    await withTestServer(async ({ baseUrl, db }) => {
      const beforeCount = db.prepare('SELECT COUNT(*) AS count FROM incidents').get().count;

      const dupRes = await apiJson(baseUrl, 'POST', '/api/incidents', {
        station_id: 'STN-NCR-01',
        affected_bay_ids: ['B2'],
        category: 'CONNECTOR_ISSUE',
        title: 'Duplicate connector fault on Bay B2',
        description: 'Second driver reported Bay B2 connector issue while incident is active.',
        reporter_role: 'driver',
        reporter_name: 'Karan Malhotra',
        symptoms: ['no_current'],
      });

      assert.equal(dupRes.status, 200);
      assert.equal(dupRes.json.ok, true);
      assert.equal(dupRes.json.data.duplicate, true);
      assert.equal(dupRes.json.data.incident.code, 'INC-1001');
      assert.ok(dupRes.json.data.incident.duplicate_count >= 1);

      const afterCount = db.prepare('SELECT COUNT(*) AS count FROM incidents').get().count;
      assert.equal(afterCount, beforeCount);
    });
  });

  test('surfaces stale telemetry after STALE simulation preset', async () => {
    await withTestServer(async ({ baseUrl }) => {
      const simRes = await apiJson(baseUrl, 'POST', '/api/simulate/telemetry', {
        station_id: 'STN-NCR-05',
        preset: 'STALE',
        age_minutes: 40,
      });
      assert.ok([200, 201].includes(simRes.status));
      assert.equal(simRes.json.ok, true);

      const stRes = await apiJson(baseUrl, 'GET', '/api/stations/STN-NCR-05');
      assert.equal(stRes.status, 200);
      assert.equal(stRes.json.ok, true);
      assert.equal(stRes.json.data.telemetry_fresh, false);
    });
  });

  test('blocks closure on seeded INC-1003 with 409 CLOSURE_GATE_BLOCKED', async () => {
    await withTestServer(async ({ baseUrl }) => {
      const closeRes = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1003/close', {
        actor_role: 'ops',
        actor_name: 'Priya Nair',
        note: 'Attempt premature closure on failed verification',
      });
      assert.equal(closeRes.status, 409);
      assert.equal(closeRes.json.ok, false);
      assert.equal(closeRes.json.error.code, 'CLOSURE_GATE_BLOCKED');

      const detailRes = await apiJson(baseUrl, 'GET', '/api/incidents/INC-1003');
      assert.equal(detailRes.status, 200);
      assert.equal(detailRes.json.data.incident.state, 'IN_REPAIR');
    });
  });

  test('executes full happy path on INC-1001 with strict human confirmation gate', async () => {
    await withTestServer(async ({ baseUrl }) => {
      // 1. Submit partner info
      const infoRes = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1001/info', {
        actor_role: 'partner',
        actor_name: 'Rajesh Kumar',
        answers: {
          led_color: 'amber blink',
          other_bays_working: 'yes',
          burnt_odor_or_smoke: 'no',
          physical_damage: 'none',
        },
      });
      assert.equal(infoRes.status, 200);
      assert.equal(infoRes.json.ok, true);

      // 2. Run approved non-invasive checks
      const chk1 = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1001/checks', {
        check_id: 'CHK_LED_STATUS',
        outcome: 'PASS',
        actor_role: 'partner',
        actor_name: 'Rajesh Kumar',
        note: 'LED recovered to green after dock inspection.',
      });
      assert.equal(chk1.status, 200);
      assert.equal(chk1.json.ok, true);

      const chk2 = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1001/checks', {
        check_id: 'CHK_RESEAT_CONNECTOR_OFF',
        outcome: 'PASS',
        actor_role: 'partner',
        actor_name: 'Rajesh Kumar',
        note: 'External connector reseated cleanly with switch OFF.',
      });
      assert.equal(chk2.status, 200);
      assert.equal(chk2.json.ok, true);

      // 3. Run fresh passing verification
      const verRes = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1001/verify', {
        actor_role: 'partner',
        actor_name: 'Rajesh Kumar',
        mode: 'FORCE_PASS',
        note: 'Verified steady charge cycle post-reseat.',
      });
      assert.equal(verRes.status, 200);
      assert.equal(verRes.json.ok, true);

      // 4. Attempt close WITHOUT human confirmation -> MUST fail 409
      const prematureClose = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1001/close', {
        actor_role: 'partner',
        actor_name: 'Rajesh Kumar',
        note: 'Trying to close before confirmation',
      });
      assert.equal(prematureClose.status, 409);
      assert.equal(prematureClose.json.ok, false);
      assert.equal(prematureClose.json.error.code, 'CLOSURE_GATE_BLOCKED');

      // 5. Attempt confirmation as 'agent' -> MUST fail 400
      const agentConfirm = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1001/confirm', {
        verification_check_id: verRes.json.data.verification_check.id,
        confirmed_by: 'StationPulse Bot',
        role: 'agent',
        decision: 'APPROVE',
        attestation: true,
        note: 'Agents must never self-confirm closure',
      });
      assert.equal(agentConfirm.status, 400);
      assert.equal(agentConfirm.json.ok, false);

      // 6. Confirm as human partner with attestation: true -> 200
      const partnerConfirm = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1001/confirm', {
        verification_check_id: verRes.json.data.verification_check.id,
        confirmed_by: 'Rajesh Kumar',
        role: 'partner',
        decision: 'APPROVE',
        attestation: true,
        note: 'Confirmed Bay B2 is charging normally and safe to restore.',
      });
      assert.equal(partnerConfirm.status, 200);
      assert.equal(partnerConfirm.json.ok, true);

      // 7. Close incident -> 200, state CLOSED, bay B2 AVAILABLE, sim_time_to_restore_min > 0
      const closeRes = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1001/close', {
        actor_role: 'partner',
        actor_name: 'Rajesh Kumar',
        note: 'Restored Bay B2 to service',
      });
      assert.equal(closeRes.status, 200);
      assert.equal(closeRes.json.ok, true);
      assert.equal(closeRes.json.data.incident.state, 'CLOSED');
      assert.ok(closeRes.json.data.incident.sim_time_to_restore_min > 0);

      const stationRes = await apiJson(baseUrl, 'GET', '/api/stations/STN-NCR-01');
      assert.equal(stationRes.status, 200);
      const bayB2 = stationRes.json.data.bays.find((b) => b.bay_code === 'B2');
      assert.ok(bayB2);
      assert.equal(bayB2.status, 'AVAILABLE');

      const auditVerify = await apiJson(baseUrl, 'GET', '/api/audit/verify');
      assert.equal(auditVerify.status, 200);
      assert.equal(auditVerify.json.data.valid, true);
    });
  });
});
