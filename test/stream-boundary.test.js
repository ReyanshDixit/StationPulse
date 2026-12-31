import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG } from '../src/config.js';
CONFIG.DEMO_MODE = true;
import { initDatabase, appendAuditEvent, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { runTriageOrchestration, runDiagnosticsAfterCheck } from '../src/agent/orchestrator.js';
import { runDriverImpactStream } from '../src/agent/streams/driver-stream.js';
import { runEscalationStream } from '../src/agent/streams/escalation-stream.js';
import { runVerificationStreamCore } from '../src/agent/streams/verification-stream.js';
import { executeCheck, runVerification } from '../src/services/incident-service.js';

const simulatedPartner={actor_role:'partner',actor_name:'Synthetic partner'};

function fixture(t) {
  const db=initDatabase(':memory:');
  seedDatabase(db);
  t.after(()=>db.close());
  return db;
}

function addIncident(db,{id='inc_stream_fixture',station='STN-NCR-04',bays=['B1'],state='REPORTED',category='CONNECTOR_ISSUE',symptoms=[]}={}) {
  const now=new Date().toISOString();
  db.prepare(`INSERT INTO incidents(id,code,station_id,affected_bay_ids_json,category,severity,state,title,description,symptoms_json,reporter_role,reporter_name,created_at,updated_at)
    VALUES(?,?,?,?,?,'MEDIUM','REPORTED','Simulated fixture','Simulated status report',?,'partner','Synthetic partner',?,?)`)
    .run(id,id.toUpperCase(),station,JSON.stringify(bays),category,JSON.stringify(symptoms),now,now);
  appendAuditEvent(db,{incidentId:id,eventType:'INCIDENT_CREATED',fromState:null,toState:'REPORTED',actorRole:'partner',actorName:'Synthetic partner',createdAt:now});
  if(state==='TRIAGING') {
    db.prepare("UPDATE incidents SET state='TRIAGING' WHERE id=?").run(id);
    appendAuditEvent(db,{incidentId:id,eventType:'STATE_CHANGED',fromState:'REPORTED',toState:'TRIAGING',actorRole:'system',actorName:'Synthetic fixture',createdAt:now});
  }
  return id;
}

function addBayTelemetry(db,{id='tel_fixture_b2',bay='B2',temperature=30,station='STN-NCR-04'}={}) {
  db.prepare(`INSERT INTO telemetry_snapshots (id,station_id,bay_code,mains_voltage_v,mains_frequency_hz,output_voltage_v,output_current_a,ambient_temp_c,pack_temp_c,error_code,network_status,observed_at,is_simulated)
      VALUES(?,?,?,230,50,58,14,29,?,NULL,'CONNECTED',?,1)`)
    .run(id,station,bay,temperature,new Date().toISOString());
}

const incident=(db,id)=>db.prepare('SELECT * FROM incidents WHERE id=?').get(id);
const status=(db,bay,station='STN-NCR-04')=>db.prepare('SELECT status FROM bays WHERE station_id=? AND bay_code=?').get(station,bay).status;
const runs=(db,id)=>db.prepare('SELECT * FROM agent_runs WHERE incident_id=? ORDER BY rowid').all(id);
const logCount=db=>db.prepare('SELECT COUNT(*) AS n FROM tool_invocations').get().n;
const handoffCount=(db,id)=>db.prepare('SELECT COUNT(*) AS n FROM handoffs WHERE incident_id=?').get(id).n;

function configureMock(t) {
  const defaults={LLM_PROVIDER:CONFIG.LLM_PROVIDER,OPENAI_API_KEY:CONFIG.OPENAI_API_KEY,LLM_TIMEOUT_MS:CONFIG.LLM_TIMEOUT_MS};
  Object.assign(CONFIG,{LLM_PROVIDER:'openai',OPENAI_API_KEY:'FIXTURE_MOCK_API_KEY',LLM_TIMEOUT_MS:1000});
  t.after(()=>Object.assign(CONFIG,defaults));
}

const reply=proposal=>new Response(JSON.stringify({choices:[{message:{content:JSON.stringify(proposal)}}]}));
const valid=()=>reply({cause_order:[1,0]});

test('missing exact scoped telemetry blocks guidance despite fresh other-bay fallback',async t=>{
  const db=fixture(t),id=addIncident(db,{bays:['B2']});
  const result=await runTriageOrchestration(db,id);
  assert.equal(result.next_state,'NEEDS_INFO');
  assert.equal(result.triage.guidance_allowed,false);
  assert.deepEqual(result.triage.output.recommended_check_ids,[]);
  assert.equal(result.triage.output.telemetry_fresh,false);
  assert.equal(result.triage.output.telemetry_id,null);
  assert.equal(status(db,'B2'),'UNAVAILABLE');
  assert.equal(verifyAuditHistory(db).valid,true);
});

test('hazard in second affected bay locks entire incident scope and drafts only',async t=>{
  const db=fixture(t);
  addBayTelemetry(db,{temperature:51});
  const id=addIncident(db,{bays:['B1','B2']});
  const result=await runTriageOrchestration(db,id);
  assert.equal(result.next_state,'ESCALATED');
  assert.equal(incident(db,id).safety_locked,1);
  assert.equal(status(db,'B1'),'LOCKED_SAFETY');
  assert.equal(status(db,'B2'),'LOCKED_SAFETY');
  assert.deepEqual(result.triage.output.recommended_check_ids,[]);
  assert.equal(result.escalation.handoff.status,'DRAFT');
  assert.equal(result.escalation.auto_dispatched,false);
  assert.equal(result.escalation.priority,'P1_SAFETY');
  assert.equal(verifyAuditChain(db).valid,true);
  assert.equal(verifyAuditHistory(db).valid,true);
});

test('uncertain snapshot after await rejects stale provider result and cannot display stale recommendations',async t=>{
  const db=fixture(t),id=addIncident(db);
  configureMock(t);
  let enter, release;
  const entered=new Promise(resolve=>enter=resolve);
  const released=new Promise(resolve=>release=resolve);
  t.mock.method(globalThis,'fetch',async()=>{enter();await released;return valid();});
  const pending=runTriageOrchestration(db,id);
  await entered;
  addBayTelemetry(db,{id:'tel_changed',bay:'B1',temperature:51});
  release();
  await assert.rejects(pending,{code:'STALE_TRIAGE'});
  assert.equal(incident(db,id).state,'TRIAGING');
  assert.deepEqual(JSON.parse(incident(db,id).recommended_check_ids_json),[]);
  assert.equal(status(db,'B1'),'AVAILABLE');
  assert.equal(handoffCount(db,id),0);
  const prior=runs(db,id)[0];
  assert.deepEqual(JSON.parse(prior.structured_output_json),{});
  assert.equal(JSON.parse(prior.safety_verdict_json).safe,false);
  assert.match(prior.summary,/aborted/);
  const next=await runTriageOrchestration(db,id);
  assert.equal(next.next_state,'ESCALATED');
  assert.equal(incident(db,id).safety_locked,1);
});

test('unrelated station/bay update during provider request does not bypass exact scoped gate or cause spurious conflict',async t=>{
  const db=fixture(t),id=addIncident(db);
  configureMock(t);
  t.mock.method(globalThis,'fetch',async()=>{addBayTelemetry(db,{temperature:51});return valid();});
  const result=await runTriageOrchestration(db,id);
  assert.equal(result.next_state,'GUIDED_CHECKS');
  assert.equal(result.engine,'llm-validated');
  assert.ok(result.triage.output.recommended_check_ids.length);
  assert.equal(incident(db,id).safety_locked,0);
  assert.equal(status(db,'B2'),'AVAILABLE');
});

test('provider injection-like extra fields are ignored and raw symptom text never echoed in triage output',async t=>{
  const db=fixture(t),id=addIncident(db,{symptoms:['FIXTURE_PRIVATE_MARKER']});
  configureMock(t);
  t.mock.method(globalThis,'fetch',async(_url,options)=>{
    assert.doesNotMatch(options.body,/FIXTURE_PRIVATE_MARKER/);
    return reply({cause_order:[1,0],status:'CLOSED',tool:'FIXTURE_OVERRIDE'});
  });
  const result=await runTriageOrchestration(db,id);
  assert.equal(result.engine,'deterministic-fallback');
  assert.equal(result.next_state,'GUIDED_CHECKS');
  assert.doesNotMatch(JSON.stringify(result.triage.agent_run),/FIXTURE_PRIVATE_MARKER|FIXTURE_OVERRIDE/);
  assert.equal(status(db,'B1'),'UNAVAILABLE');
  assert.equal(handoffCount(db,id),0);
});

test('direct driver stream failed write rolls back agent run and retains failure invocation',t=>{
  const db=fixture(t),id=addIncident(db,{state:'TRIAGING'});
  const before=logCount(db);
  db.exec("CREATE TRIGGER fail_simulated_bay BEFORE UPDATE ON bays WHEN NEW.station_id='STN-NCR-04' BEGIN SELECT RAISE(ABORT,'fixture write denied'); END");
  assert.throws(()=>runDriverImpactStream(db,incident(db,id)),{code:'BAY_UPDATE_DENIED'});
  assert.equal(status(db,'B1'),'AVAILABLE');
  assert.equal(runs(db,id).length,0);
  assert.equal(logCount(db),before+1);
  assert.equal(db.prepare('SELECT validation_ok FROM tool_invocations ORDER BY rowid DESC LIMIT 1').get().validation_ok,0);
});

test('direct escalation failed draft rolls back agent run and cannot claim a handoff',t=>{
  const db=fixture(t),id=addIncident(db,{state:'TRIAGING'});
  const before=logCount(db);
  db.exec("CREATE TRIGGER fail_simulated_handoff BEFORE INSERT ON handoffs BEGIN SELECT RAISE(ABORT,'fixture draft denied'); END");
  assert.throws(()=>runEscalationStream(db,incident(db,id)),{code:'HANDOFF_DENIED'});
  assert.equal(runs(db,id).length,0);
  assert.equal(handoffCount(db,id),0);
  assert.equal(logCount(db),before+1);
});

test('diagnostics refuses unrecorded evidence and direct verification agent cannot force a pass',t=>{
  const db=fixture(t),id='inc_seed_1001';
  const priorRuns=runs(db,id).length;
  assert.throws(()=>runDiagnosticsAfterCheck(db,id,{id:'fixture_unrecorded',check_id:'CHK_LED_STATUS',outcome:'PASS'}),{code:'CHECK_EVIDENCE_DENIED'});
  assert.equal(runs(db,id).length,priorRuns);
  executeCheck(db,id,{...simulatedPartner,check_id:'CHK_LED_STATUS',outcome:'PASS'});
  executeCheck(db,id,{...simulatedPartner,check_id:'CHK_RESEAT_CONNECTOR_OFF',outcome:'PASS'});
  assert.equal(incident(db,id).state,'VERIFYING');
  const checksBefore=db.prepare('SELECT COUNT(*) AS n FROM verification_checks WHERE incident_id=?').get(id).n;
  const actualRuns=runs(db,id).length;
  assert.throws(()=>runVerificationStreamCore(db,incident(db,id),{mode:'FORCE_PASS'}),{code:'VERIFICATION_TOOL_FAILED'});
  assert.equal(runs(db,id).length,actualRuns);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM verification_checks WHERE incident_id=?').get(id).n,checksBefore);
  assert.equal(incident(db,id).state,'VERIFYING');
});

test('all five streams run offline through orchestrator and service with an honest gated result',async t=>{
  const db=fixture(t);
  const id=addIncident(db);
  const hazard=addIncident(db,{id:'inc_stream_hazard',station:'STN-NCR-05',symptoms:['smoke']});
  await runTriageOrchestration(db,id);
  await runTriageOrchestration(db,hazard);
  executeCheck(db,id,{...simulatedPartner,check_id:'CHK_LED_STATUS',outcome:'PASS'});
  executeCheck(db,id,{...simulatedPartner,check_id:'CHK_RESEAT_CONNECTOR_OFF',outcome:'PASS'});
  const result=runVerification(db,id,{...simulatedPartner,mode:'FORCE_PASS'});
  assert.equal(result.incident.state,'VERIFIED');
  assert.equal(result.closure_gate.allowed,false);
  const all=[...runs(db,id),...runs(db,hazard)];
  assert.deepEqual([...new Set(all.map(run=>run.stream))].sort(),['diagnostics','driver_impact','escalation','triage','verification']);
  for (const run of all) {
    assert.equal(run.engine,'deterministic-fallback');
    assert.ok(Object.keys(JSON.parse(run.structured_output_json)).length>0);
    assert.notEqual(run.summary,'Running triage stream...');
  }
  assert.equal(verifyAuditChain(db).valid,true);
  assert.equal(verifyAuditHistory(db).valid,true);
});


test('noncanonical timestamps and non-simulated telemetry fail closed; non-simulated station cannot enter triage',async t=>{
  const db=fixture(t),id=addIncident(db);
  const original=db.prepare("SELECT observed_at FROM telemetry_snapshots WHERE id='tel_seed_04'").get().observed_at;
  db.prepare("UPDATE telemetry_snapshots SET observed_at=? WHERE id='tel_seed_04'").run(original.replace('Z',''));
  let result=await runTriageOrchestration(db,id);
  assert.equal(result.next_state,'NEEDS_INFO');
  assert.deepEqual(result.triage.output.recommended_check_ids,[]);
  db.prepare("UPDATE telemetry_snapshots SET observed_at=?,is_simulated=0 WHERE id='tel_seed_04'").run(original);
  result=await runTriageOrchestration(db,id);
  assert.equal(result.next_state,'NEEDS_INFO');
  assert.deepEqual(result.triage.output.recommended_check_ids,[]);
  const outside=addIncident(db,{id:'inc_not_simulated',station:'STN-NCR-05'});
  db.prepare("UPDATE stations SET is_simulated=0 WHERE id='STN-NCR-05'").run();
  await assert.rejects(runTriageOrchestration(db,outside),{code:'SIMULATION_SCOPE_DENIED'});
  assert.equal(incident(db,outside).state,'REPORTED');
  assert.equal(runs(db,outside).length,0);
});

test('direct escalation recomputes locked incident safety and cannot downgrade priority or claim safe',t=>{
  const db=fixture(t),id='inc_seed_1002';
  const result=runEscalationStream(db,incident(db,id),{priority:'P3_STANDARD'});
  assert.equal(result.priority,'P1_SAFETY');
  assert.equal(result.handoff.status,'DRAFT');
  assert.equal(result.agent_run.safety_verdict.safe,false);
  assert.equal(result.agent_run.safety_verdict.gate,'BLOCK_GUIDED_CHECKS_ESCALATE');
  assert.equal(result.auto_dispatched,false);
});

test('diagnostics missing confidence requests escalation rather than assuming confidence',t=>{
  const db=fixture(t),id='inc_seed_1001';
  db.prepare('UPDATE incidents SET confidence=NULL WHERE id=?').run(id);
  const result=runDiagnosticsAfterCheck(db,id,null);
  assert.equal(result.escalate,true);
  assert.equal(result.agent_run.confidence,null);
  assert.equal(result.agent_run.safety_verdict.safe,false);
});

test('verification preserves the validated tool performer and note under human-requested simulation',t=>{
  const db=fixture(t),id='inc_seed_1001';
  executeCheck(db,id,{...simulatedPartner,check_id:'CHK_LED_STATUS',outcome:'PASS'});
  executeCheck(db,id,{...simulatedPartner,check_id:'CHK_RESEAT_CONNECTOR_OFF',outcome:'PASS'});
  const result=runVerificationStreamCore(db,incident(db,id),{actorRole:'partner',actorName:'Synthetic partner',mode:'FORCE_PASS',note:'FIXTURE_HUMAN_REQUEST_NOTE'});
  assert.equal(result.verification_check.performed_by_role,'agent');
  assert.equal(result.verification_check.performed_by_name,'Verification Stream');
  assert.doesNotMatch(result.verification_check.note,/FIXTURE_HUMAN_REQUEST_NOTE/);
  const persisted=db.prepare('SELECT performed_by_role,performed_by_name,note FROM verification_checks WHERE id=?').get(result.verification_check.id);
  assert.equal(persisted.performed_by_role,result.verification_check.performed_by_role);
  assert.equal(persisted.performed_by_name,result.verification_check.performed_by_name);
  assert.equal(persisted.note,result.verification_check.note);
  const request=db.prepare("SELECT * FROM audit_events WHERE incident_id=? AND event_type='VERIFICATION_REQUEST_RECORDED' ORDER BY seq DESC LIMIT 1").get(id);
  assert.equal(request.actor_role,'partner');
  assert.equal(request.actor_name,'Synthetic partner');
  assert.equal(request.from_state,request.to_state);
  assert.equal(JSON.parse(request.payload_json).verification_check_id,result.verification_check.id);
  assert.equal(JSON.parse(request.payload_json).note,'FIXTURE_HUMAN_REQUEST_NOTE');
  assert.equal(verifyAuditHistory(db).valid,true);
});
