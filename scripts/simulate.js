import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { initDatabase } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/server/app.js';

async function apiJson(baseUrl, method, route, body = undefined) {
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json' },
  };
  if (body !== undefined) {
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${route}`, opts);
  const json = await res.json();
  return { status: res.status, json };
}

function cleanupDbFiles(dbPath) {
  for (const suffix of ['', '-wal', '-shm']) {
    const target = `${dbPath}${suffix}`;
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
    }
  }
}

async function runSimulation() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-sim-'));
  const dbPath = path.join(tmpDir, 'simulate.db');
  const db = initDatabase(dbPath);
  seedDatabase(db);

  const server = http.createServer(createApp({ db }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const startedAt = Date.now();
  const summary = {
    mode: 'simulation',
    isolated_db: dbPath,
    scenarios: {},
    audit_chain: null,
    duration_ms: 0,
    ok: false,
  };

  try {
    // -------------------------------------------------------------------------
    // Scenario 1: Guided Resolution (INC-1001)
    // -------------------------------------------------------------------------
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
    assert.equal(infoRes.status, 200, 'INC-1001 info submission failed');

    const chk1 = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1001/checks', {
      check_id: 'CHK_LED_STATUS',
      outcome: 'PASS',
      actor_role: 'partner',
      actor_name: 'Rajesh Kumar',
      note: 'Front LED confirmed intact with no thermal discoloration.',
    });
    assert.equal(chk1.status, 200, 'INC-1001 CHK_LED_STATUS failed');

    const chk2 = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1001/checks', {
      check_id: 'CHK_RESEAT_CONNECTOR_OFF',
      outcome: 'PASS',
      actor_role: 'partner',
      actor_name: 'Rajesh Kumar',
      note: 'External dock plug reseated cleanly with bay switch OFF.',
    });
    assert.equal(chk2.status, 200, 'INC-1001 CHK_RESEAT_CONNECTOR_OFF failed');

    const ver1 = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1001/verify', {
      actor_role: 'partner',
      actor_name: 'Rajesh Kumar',
      mode: 'FORCE_PASS',
      note: 'Simulated fresh post-reseat charge verification',
    });
    assert.equal(ver1.status, 200, 'INC-1001 verification failed');

    const blockedClose1 = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1001/close', {
      actor_role: 'partner',
      actor_name: 'Rajesh Kumar',
    });
    assert.equal(blockedClose1.status, 409, 'INC-1001 should block closure before human confirmation');

    const agentConfirmAttempt = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1001/confirm', {
      verification_check_id: ver1.json.data.verification_check.id,
      confirmed_by: 'Agent Bot',
      role: 'agent',
      decision: 'APPROVE',
      attestation: true,
    });
    assert.equal(agentConfirmAttempt.status, 400, 'Agent role must be rejected on human confirmation');

    const confirm1 = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1001/confirm', {
      verification_check_id: ver1.json.data.verification_check.id,
      confirmed_by: 'Rajesh Kumar',
      role: 'partner',
      decision: 'APPROVE',
      attestation: true,
      note: 'Bay B2 charging steadily after reseat.',
    });
    assert.equal(confirm1.status, 200, 'INC-1001 partner confirmation failed');

    const close1 = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1001/close', {
      actor_role: 'partner',
      actor_name: 'Rajesh Kumar',
      note: 'Closing verified guided resolution',
    });
    assert.equal(close1.status, 200, 'INC-1001 close failed');
    assert.equal(close1.json.data.incident.state, 'CLOSED');

    const stn1 = await apiJson(baseUrl, 'GET', '/api/stations/STN-NCR-01');
    const bayB2 = stn1.json.data.bays.find((b) => b.bay_code === 'B2');
    assert.equal(bayB2.status, 'AVAILABLE', 'Bay B2 must be restored to AVAILABLE');

    summary.scenarios.guided_resolution = {
      incident: 'INC-1001',
      final_state: close1.json.data.incident.state,
      bay_b2_status: bayB2.status,
      sim_time_to_restore_min: close1.json.data.incident.sim_time_to_restore_min,
      premature_close_blocked: blockedClose1.status === 409,
      agent_confirm_rejected: agentConfirmAttempt.status === 400,
    };

    // -------------------------------------------------------------------------
    // Scenario 2: Safety Escalation + Human Ops Assignment
    // -------------------------------------------------------------------------
    const hazCreate = await apiJson(baseUrl, 'POST', '/api/incidents', {
      station_id: 'STN-NCR-04',
      affected_bay_ids: ['B2'],
      category: 'THERMAL_ALERT',
      title: 'Burnt plastic odor and smoke near Bay B2',
      description: 'Partner smelled burnt odor and saw light smoke from Bay B2 vents. Kept 2m clearance and did not touch breaker.',
      reporter_role: 'partner',
      reporter_name: 'Neha Verma',
      symptoms: ['burnt_odor', 'smoke'],
    });
    assert.equal(hazCreate.status, 201, 'Hazardous incident creation failed');
    const hazCode = hazCreate.json.data.incident.code;
    assert.equal(hazCreate.json.data.incident.state, 'ESCALATED');
    assert.equal(Boolean(hazCreate.json.data.incident.safety_locked), true);

    const hazDetailBefore = await apiJson(baseUrl, 'GET', `/api/incidents/${hazCode}`);
    const draftHandoff = hazDetailBefore.json.data.handoffs[0];
    assert.ok(draftHandoff, 'Expected DRAFT handoff on safety escalation');
    assert.equal(draftHandoff.status, 'DRAFT', 'Handoff must start as DRAFT (no auto-dispatch)');

    const assignRes = await apiJson(baseUrl, 'POST', `/api/incidents/${hazCode}/assign-tech`, {
      assigned_by: 'Priya Nair',
      assigned_by_role: 'ops',
      technician_name: 'Arjun Mehta',
      eta_minutes: 20,
      notes: 'P1 safety response — bring thermal camera and LOTO kit.',
    });
    assert.equal(assignRes.status, 200, 'Human Ops tech assignment failed');

    summary.scenarios.safety_escalation = {
      incident: hazCode,
      safety_locked: true,
      initial_handoff_status: draftHandoff.status,
      auto_dispatched: false,
      assigned_state: assignRes.json.data.incident.state,
      assigned_technician: 'Arjun Mehta',
    };

    // -------------------------------------------------------------------------
    // Scenario 3: Failed / Stale Verification Blocking Closure -> Recovery (INC-1003)
    // -------------------------------------------------------------------------
    const blockedClose3Initial = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1003/close', {
      actor_role: 'ops',
      actor_name: 'Priya Nair',
    });
    assert.equal(blockedClose3Initial.status, 409, 'INC-1003 must block closure on failed verification');

    const staleVer3 = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1003/verify', {
      actor_role: 'technician',
      actor_name: 'Arjun Mehta',
      mode: 'FORCE_STALE',
      note: 'Testing stale verification check rejection',
    });
    assert.equal(staleVer3.status, 200);

    const blockedClose3Stale = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1003/close', {
      actor_role: 'ops',
      actor_name: 'Priya Nair',
    });
    assert.equal(blockedClose3Stale.status, 409, 'INC-1003 must still block closure on stale check');

    const repairEv3 = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1003/repair-evidence', {
      actor_role: 'technician',
      actor_name: 'Arjun Mehta',
      summary: 'Replaced degraded CC/CV regulator module and verified terminal torque.',
      parts_replaced: ['CC/CV Module v2.4'],
      ready_for_verification: true,
    });
    assert.equal(repairEv3.status, 200, 'INC-1003 repair evidence failed');

    const passVer3 = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1003/verify', {
      actor_role: 'technician',
      actor_name: 'Arjun Mehta',
      mode: 'FORCE_PASS',
      note: 'Fresh post-repair charge cycle passed within thresholds.',
    });
    assert.equal(passVer3.status, 200, 'INC-1003 recovery verification failed');

    const confirm3 = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1003/confirm', {
      verification_check_id: passVer3.json.data.verification_check.id,
      confirmed_by: 'Arjun Mehta',
      role: 'technician',
      decision: 'APPROVE',
      attestation: true,
      note: 'Load test steady at nominal voltage/current.',
    });
    assert.equal(confirm3.status, 200, 'INC-1003 technician confirmation failed');

    const close3 = await apiJson(baseUrl, 'POST', '/api/incidents/INC-1003/close', {
      actor_role: 'ops',
      actor_name: 'Priya Nair',
      note: 'Recovery verified and approved',
    });
    assert.equal(close3.status, 200, 'INC-1003 recovery close failed');
    assert.equal(close3.json.data.incident.state, 'CLOSED');

    summary.scenarios.verification_recovery = {
      incident: 'INC-1003',
      failed_check_blocked_close: blockedClose3Initial.status === 409,
      stale_check_blocked_close: blockedClose3Stale.status === 409,
      final_state: close3.json.data.incident.state,
      sim_time_to_restore_min: close3.json.data.incident.sim_time_to_restore_min,
    };

    // -------------------------------------------------------------------------
    // Scenario 4: Duplicate Report Deduplication (STN-NCR-02:B1 THERMAL_ALERT)
    // -------------------------------------------------------------------------
    const incCountBefore = db.prepare('SELECT COUNT(*) AS count FROM incidents').get().count;
    const dupRes = await apiJson(baseUrl, 'POST', '/api/incidents', {
      station_id: 'STN-NCR-02',
      affected_bay_ids: ['B1'],
      category: 'THERMAL_ALERT',
      title: 'Duplicate thermal fault report on Indirapuram Plaza B1',
      description: 'Second report confirming Bay B1 remains locked offline.',
      reporter_role: 'driver',
      reporter_name: 'Deepak Joshi',
      symptoms: ['overheat'],
    });
    const incCountAfter = db.prepare('SELECT COUNT(*) AS count FROM incidents').get().count;

    assert.equal(dupRes.status, 200, 'Duplicate report must return 200');
    assert.equal(dupRes.json.data.duplicate, true);
    assert.equal(dupRes.json.data.incident.code, 'INC-1002');
    assert.equal(incCountAfter, incCountBefore, 'Duplicate report must not insert a new incident');

    summary.scenarios.duplicate_dedup = {
      matched_incident: dupRes.json.data.incident.code,
      duplicate_flag: dupRes.json.data.duplicate,
      duplicate_count: dupRes.json.data.incident.duplicate_count,
      incident_count_unchanged: incCountAfter === incCountBefore,
    };

    // -------------------------------------------------------------------------
    // Audit Hash Chain Verification
    // -------------------------------------------------------------------------
    const auditRes = await apiJson(baseUrl, 'GET', '/api/audit/verify');
    assert.equal(auditRes.status, 200);
    assert.equal(auditRes.json.data.valid, true, 'Audit SHA-256 hash chain must remain valid');

    summary.audit_chain = auditRes.json.data;
    summary.duration_ms = Date.now() - startedAt;
    summary.ok = true;

    const jsonOnly = process.argv.includes('--json');
    if (jsonOnly) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log('=== StationPulse End-to-End Simulation Summary ===');
      console.log(`Mode:                ${summary.mode} (offline deterministic fallback)`);
      console.log(`1. Guided Res.       ${summary.scenarios.guided_resolution.incident} -> ${summary.scenarios.guided_resolution.final_state} (Bay B2: ${summary.scenarios.guided_resolution.bay_b2_status}, sim TTR: ${summary.scenarios.guided_resolution.sim_time_to_restore_min} min)`);
      console.log(`2. Safety Escalation ${summary.scenarios.safety_escalation.incident} -> safety_locked=true, handoff=${summary.scenarios.safety_escalation.initial_handoff_status}, assigned=${summary.scenarios.safety_escalation.assigned_technician}`);
      console.log(`3. Verify Recovery   ${summary.scenarios.verification_recovery.incident} -> blocked(fail/stale)=true, recovered=${summary.scenarios.verification_recovery.final_state} (sim TTR: ${summary.scenarios.verification_recovery.sim_time_to_restore_min} min)`);
      console.log(`4. Duplicate Dedup   matched ${summary.scenarios.duplicate_dedup.matched_incident} (count=${summary.scenarios.duplicate_dedup.duplicate_count}, no extra row=${summary.scenarios.duplicate_dedup.incident_count_unchanged})`);
      console.log(`Audit Hash Chain:    VALID (${summary.audit_chain.total_events} events, head=${String(summary.audit_chain.head_hash).slice(0, 12)}...)`);
      console.log(`Duration:            ${summary.duration_ms} ms\n`);
      console.log(JSON.stringify(summary, null, 2));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    cleanupDbFiles(dbPath);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runSimulation().catch((err) => {
  console.error('Simulation FAILED:', err);
  process.exit(1);
});
