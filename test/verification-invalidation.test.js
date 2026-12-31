import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { initDatabase, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { executeCheck, runVerification, confirmClosure, closeIncident, recordRepairEvidence } from '../src/services/incident-service.js';
import { simulateTelemetry } from '../src/services/station-service.js';
import { evaluateClosureGate } from '../src/domain/closure-gate.js';
import { CONFIG } from '../src/config.js';
CONFIG.DEMO_MODE = true;

const partner={actor_role:'partner',actor_name:'Synthetic partner'};
const ops={actor_role:'ops',actor_name:'Synthetic ops'};
const id='inc_seed_1001',station_id='STN-NCR-01';
const incident=db=>db.prepare('SELECT * FROM incidents WHERE id=?').get(id);
const gate=db=>evaluateClosureGate(db,incident(db));
const status=db=>db.prepare('SELECT status FROM bays WHERE id=?').get(station_id+':B2').status;
const review=(db,check,decision='APPROVE')=>confirmClosure(db,id,{confirmed_by:partner.actor_name,role:partner.actor_role,decision,attestation:decision==='APPROVE',verification_check_id:check.id});
function fixture(t){
  const db=initDatabase(':memory:');t.after(()=>db.close());seedDatabase(db);
  simulateTelemetry(db,{station_id,bay_id:'B2',preset:'HEALTHY'});
  for(const check_id of ['CHK_LED_STATUS','CHK_RESEAT_CONNECTOR_OFF'])executeCheck(db,id,{...partner,check_id,outcome:'PASS'});
  const result=runVerification(db,id,{...partner,mode:'AUTO'});
  assert.equal(result.gate.allowed,true); review(db,result.verification_check);assert.equal(gate(db).allowed,true);
  return {db,check:result.verification_check};
}

test('a later adverse observation permanently invalidates old verification even after healthy telemetry; new evidence and attestation restore eligibility only',async t=>{
  const {db,check}=fixture(t);
  await pause(3);
  simulateTelemetry(db,{station_id,bay_id:'B2',preset:'THERMAL_SPIKE'});
  assert.equal(gate(db).allowed,false);
  await pause(3);
  simulateTelemetry(db,{station_id,bay_id:'B2',preset:'HEALTHY'});
  assert.equal(gate(db).allowed,false);
  assert.throws(()=>closeIncident(db,id,ops),{code:'CLOSURE_GATE_BLOCKED'});
  assert.equal(status(db),'UNAVAILABLE');assert.equal(incident(db).state,'VERIFIED');
  assert.throws(()=>review(db,check),{code:'STALE_CONFIRMATION'});
  review(db,check,'REJECT');
  recordRepairEvidence(db,id,{...ops,summary:'Synthetic completed evidence',ready_for_verification:true});await pause(3);
  const fresh=runVerification(db,id,{...ops,mode:'AUTO'});
  assert.equal(fresh.gate.allowed,true);assert.notEqual(fresh.verification_check.id,check.id);
  assert.equal(gate(db).allowed,false);assert.throws(()=>review(db,check),{code:'STALE_CONFIRMATION'});
  review(db,fresh.verification_check);assert.equal(gate(db).allowed,true);
  assert.equal(closeIncident(db,id,ops).incident.state,'CLOSED');assert.equal(status(db),'AVAILABLE');
  assert.equal(verifyAuditChain(db).valid,true);assert.equal(verifyAuditHistory(db).valid,true);
});

test('same-timestamp scoped adverse recording is ordered by audit sequence, not masked by healthy or re-aged telemetry',t=>{
  const {db,check}=fixture(t);const at=Date.parse(check.observed_at);
  simulateTelemetry(db,{station_id,bay_id:'B2',preset:'THERMAL_SPIKE'},{nowMs:at});
  simulateTelemetry(db,{station_id,bay_id:'B2',preset:'HEALTHY'},{nowMs:at});
  assert.equal(gate(db).allowed,false);
  simulateTelemetry(db,{station_id,bay_id:'B2',preset:'STALE'},{nowMs:at});
  simulateTelemetry(db,{station_id,bay_id:'B2',preset:'HEALTHY'},{nowMs:at});
  assert.equal(gate(db).allowed,false);
  assert.throws(()=>closeIncident(db,id,ops),{code:'CLOSURE_GATE_BLOCKED'});assert.equal(status(db),'UNAVAILABLE');
  assert.equal(verifyAuditChain(db).valid,true);
});

test('earlier scoped evidence and later healthy or unrelated-bay or unrelated-station samples do not invalidate proof',t=>{
  const {db,check}=fixture(t);const at=Date.parse(check.observed_at);
  simulateTelemetry(db,{station_id,bay_id:'B1',preset:'THERMAL_SPIKE'},{nowMs:at});
  simulateTelemetry(db,{station_id:'STN-NCR-04',bay_id:'B2',preset:'THERMAL_SPIKE'},{nowMs:at});
  simulateTelemetry(db,{station_id,bay_id:'B2',preset:'HEALTHY'},{nowMs:at});
  assert.equal(gate(db).allowed,true);
  assert.equal(closeIncident(db,id,ops).incident.state,'CLOSED');
  assert.equal(verifyAuditChain(db).valid,true);
});

test('expired or already invalid proof skips history scan; active eligible proof scans scoped history',t=>{
  const {db,check}=fixture(t);const queries=[];
  const observedDb={prepare(sql){queries.push(sql);return db.prepare(sql);}};
  assert.equal(evaluateClosureGate(observedDb,incident(db)).allowed,true);
  assert.ok(queries.some(sql=>sql.includes("event_type='SIM_TELEMETRY_INJECTED'")));
  queries.length=0;
  const expired=evaluateClosureGate(observedDb,incident(db),{nowMs:Date.parse(check.observed_at)+900001});
  assert.equal(expired.allowed,false);assert.equal(expired.checks.verification_fresh,false);
  assert.ok(!queries.some(sql=>sql.includes("event_type='SIM_TELEMETRY_INJECTED'")||sql.includes('station_id=? AND observed_at>?')));
});
