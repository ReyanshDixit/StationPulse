import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { CONFIG } from '../src/config.js';
CONFIG.DEMO_MODE = true;
import { appendAuditEvent, initDatabase } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/server/app.js';
import { createLocalHttpServer } from '../src/server/perimeter.js';

CONFIG.LLM_PROVIDER='none';
CONFIG.OPENAI_API_KEY='';
CONFIG.GEMINI_API_KEY='';

const partner={actor_role:'partner',actor_name:'Synthetic partner'};
const ops={actor_role:'ops',actor_name:'Synthetic ops'};
const tech={actor_role:'technician',actor_name:'Arjun Mehta'};
const RESET={actor_role:'ops',confirmation:'CREATE_NEW_SIMULATION'};
const edges={REPORTED:['TRIAGING','ESCALATED'],TRIAGING:['NEEDS_INFO','GUIDED_CHECKS','ESCALATED'],NEEDS_INFO:['TRIAGING','ESCALATED'],GUIDED_CHECKS:['AWAITING_REPAIR','ESCALATED','VERIFYING','NEEDS_INFO'],ESCALATED:['TECH_ASSIGNED','AWAITING_REPAIR'],TECH_ASSIGNED:['IN_REPAIR','ESCALATED'],IN_REPAIR:['AWAITING_REPAIR','VERIFYING','ESCALATED'],AWAITING_REPAIR:['IN_REPAIR','VERIFYING','ESCALATED'],VERIFYING:['VERIFIED','IN_REPAIR','ESCALATED'],VERIFIED:['CLOSED','IN_REPAIR'],CLOSED:[]};

function replay(db) {
  const incidents=db.prepare('SELECT id,code,state FROM incidents ORDER BY code').all();
  const ids=new Set(incidents.map(i=>i.id));
  const histories=new Map();
  let previous='GENESIS',seq=0;
  for(const row of db.prepare('SELECT * FROM audit_events ORDER BY seq').iterate()) {
    assert.equal(row.seq,++seq);
    assert.equal(row.prev_hash,previous);
    const canonical=[previous,row.event_id,row.incident_id||'',row.event_type,row.from_state||'',row.to_state||'',row.actor_role,row.actor_name,row.payload_json,row.created_at].join('|');
    assert.equal(row.event_hash,createHash('sha256').update(canonical).digest('hex'));
    assert.equal(new Date(row.created_at).toISOString(),row.created_at);
    previous=row.event_hash;
    if(row.incident_id===null){assert.equal(row.from_state,null);assert.equal(row.to_state,null);continue;}
    assert.ok(ids.has(row.incident_id));
    if(!histories.has(row.incident_id)){
      assert.equal(row.event_type,'INCIDENT_CREATED');assert.equal(row.from_state,null);assert.equal(row.to_state,'REPORTED');
      histories.set(row.incident_id,['REPORTED']);continue;
    }
    const states=histories.get(row.incident_id),state=states.at(-1);
    assert.notEqual(row.event_type,'INCIDENT_CREATED');
    assert.equal(row.from_state,state);
    if(row.to_state!==state){assert.notEqual(state,'CLOSED');assert.ok(edges[state].includes(row.to_state),`${state} -> ${row.to_state}`);states.push(row.to_state);}
  }
  assert.equal(histories.size,incidents.length);
  for(const incident of incidents)assert.equal(histories.get(incident.id).at(-1),incident.state);
  return {head:previous,count:seq,states:Object.fromEntries(incidents.map(i=>[i.code,histories.get(i.id)]))};
}

async function fixture(t,{disk=false}={}){
  const temp=disk?fs.mkdtempSync(path.join(os.tmpdir(),'stationpulse-demo-e2e-')):null;
  const dbPath=temp?path.join(temp,'original.db'):':memory:';
  const db=initDatabase(dbPath);seedDatabase(db);
  const app=createApp({db,...(disk?{dbPath}:{}),logger:()=>{}});
  const server=createLocalHttpServer(app);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));if(!app.closeOwnedDatabase())db.close();if(temp)fs.rmSync(temp,{recursive:true,force:true});});
  const base=`http://127.0.0.1:${server.address().port}`;
  const request=async(method,route,body,key)=>{
    const res=await fetch(base+route,{method,headers:{...(body===undefined?{}:{'Content-Type':'application/json'}),...(key?{'Idempotency-Key':key}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:res.status,body:await res.json(),headers:res.headers};
  };
  async function ok(method,route,body,status=200,key){const response=await request(method,route,body,key);assert.equal(response.status,status,JSON.stringify(response.body));assert.equal(response.body.ok,true);return response.body.data;}
  async function deny(method,route,body,status,code){const response=await request(method,route,body);assert.equal(response.status,status,JSON.stringify(response.body));assert.equal(response.body.ok,false);if(code)assert.equal(response.body.error.code,code);return response.body.error;}
  return {db,dbPath,temp,request,ok,deny};
}
const count=(db,table,id)=>id===undefined?db.prepare(`SELECT count(*) n FROM ${table}`).get().n:db.prepare(`SELECT count(*) n FROM ${table} WHERE incident_id=?`).get(id).n;
const state=(db,id)=>db.prepare('SELECT state,safety_locked,duplicate_count FROM incidents WHERE id=?').get(id);
const bay=(db,station,code)=>db.prepare('SELECT status FROM bays WHERE station_id=? AND bay_code=?').get(station,code).status;
const confirm=(id,decision='APPROVE',attestation=true)=>({verification_check_id:id,confirmed_by:'Synthetic reviewer',role:'ops',decision,attestation});

async function assertApiAudit(f){
  const actual=replay(f.db),audit=await f.ok('GET','/api/audit/verify');
  assert.equal(audit.valid,true);assert.equal(audit.hash_valid,true);assert.equal(audit.semantic_history.valid,true);assert.equal(audit.total_events,actual.count);assert.equal(audit.head_hash,actual.head);assert.equal(audit.semantic_history.total_incidents,Object.keys(actual.states).length);
  const feed=await f.ok('GET','/api/audit?limit=100');
  assert.equal(feed.chain_status.head_hash,actual.head);
  const stored=f.db.prepare('SELECT seq,event_id,incident_id,event_type,from_state,to_state,event_hash FROM audit_events ORDER BY seq DESC').all();
  assert.deepEqual(feed.events.map(({seq,event_id,incident_id,event_type,from_state,to_state,event_hash})=>({seq,event_id,incident_id,event_type,from_state,to_state,event_hash})),stored.map(row=>({...row})));
  return actual;
}

test('three seeded cases have stable inventory, evidence, and exact legal audited histories',async t=>{
  const f=await fixture(t),{db}=f;
  const expected={stations:5,bays:20,batteries:24,telemetry_snapshots:6,incidents:3,evidence:6,check_executions:1,verification_checks:2,human_confirmations:0,handoffs:2,agent_runs:4,tool_invocations:3,audit_events:15};
  for(const [table,n] of Object.entries(expected))assert.equal(count(db,table),n,table);
  const ready=await f.ok('GET','/api/ready');assert.equal(ready.status,'ready');
  const histories=await assertApiAudit(f);
  assert.deepEqual(histories.states,{'INC-1001':['REPORTED','TRIAGING','GUIDED_CHECKS'],'INC-1002':['REPORTED','ESCALATED'],'INC-1003':['REPORTED','TRIAGING','GUIDED_CHECKS','ESCALATED','TECH_ASSIGNED','IN_REPAIR','VERIFYING','IN_REPAIR']});
  const one=await f.ok('GET','/api/incidents/INC-1001');assert.equal(one.guided_check_gate.allowed,true);assert.equal(bay(db,'STN-NCR-01','B2'),'UNAVAILABLE');
  for(const required of ['verification_present','verification_fresh','verification_newer_than_repair','human_confirmation_approved'])assert.equal(one.closure_gate.checks[required],false);
  assert.deepEqual(one.evidence.map(x=>x.type).sort(),['FAULT_REPORT','TELEMETRY_REF']);
  const two=await f.ok('GET','/api/incidents/INC-1002');assert.equal(two.guided_check_gate.allowed,false);assert.equal(two.incident.safety_locked,true);assert.equal(two.handoffs[0].status,'DRAFT');assert.equal(two.handoffs[0].priority,'P1_SAFETY');assert.equal(two.closure_gate.checks.no_safety_lock,false);
  assert.deepEqual(two.evidence.map(x=>x.type).sort(),['DUPLICATE_REPORT','FAULT_REPORT','SAFETY_LOCK']);
  for(const code of ['B1','B2'])assert.equal(bay(db,'STN-NCR-02',code),'LOCKED_SAFETY');
  const three=await f.ok('GET','/api/incidents/INC-1003');assert.equal(three.closure_gate.allowed,false);assert.equal(three.verification_checks.length,2);assert.equal(three.verification_checks[0].result,'FAIL');assert.equal(three.verification_checks[1].result,'PASS');
  assert.equal(three.closure_gate.checks.verification_passed,false);assert.equal(three.closure_gate.checks.state_ready_to_close,false);
  assert.deepEqual(three.evidence.map(x=>x.type),['REPAIR_LOG']);assert.deepEqual(three.verification_checks.map(x=>x.id),['ver_1003_fail','ver_1003_stale']);
});

test('guided resolution uses fresh scoped AUTO, requires exact attestation, and closes terminally',async t=>{
  const f=await fixture(t),{db}=f;
  await f.ok('POST','/api/simulate/telemetry',{station_id:'STN-NCR-01',bay_id:'B2',preset:'HEALTHY'},201);
  for(const id of ['CHK_LED_STATUS','CHK_RESEAT_CONNECTOR_OFF'])await f.ok('POST','/api/incidents/INC-1001/checks',{...partner,check_id:id,outcome:'PASS'});
  const proof=await f.ok('POST','/api/incidents/INC-1001/verify',{...partner,mode:'AUTO'});
  assert.equal(proof.incident.state,'VERIFIED');assert.equal(proof.verification_check.result,'PASS');assert.equal(proof.gate.allowed,true);assert.equal(bay(db,'STN-NCR-01','B2'),'UNAVAILABLE');
  await f.deny('POST','/api/incidents/INC-1001/close',ops,409,'CLOSURE_GATE_BLOCKED');
  await f.deny('POST','/api/incidents/INC-1001/confirm',{...confirm(proof.verification_check.id),role:'agent'},400,'VALIDATION_ERROR');
  await f.deny('POST','/api/incidents/INC-1001/confirm',confirm(proof.verification_check.id,'APPROVE',false),400,'ATTESTATION_REQUIRED');
  assert.equal(count(db,'human_confirmations','inc_seed_1001'),0);
  const review=await f.ok('POST','/api/incidents/INC-1001/confirm',confirm(proof.verification_check.id));
  assert.equal(review.closure_gate.allowed,true);assert.equal(Object.values(review.closure_gate.checks).every(Boolean),true);
  const closed=await f.ok('POST','/api/incidents/INC-1001/close',ops);assert.equal(closed.incident.state,'CLOSED');assert.equal(state(db,'inc_seed_1001').state,'CLOSED');assert.equal(bay(db,'STN-NCR-01','B2'),'AVAILABLE');
  await f.deny('POST','/api/incidents/INC-1001/verify',{...partner,mode:'AUTO'},409,'TERMINAL_STATE');
  await f.deny('POST','/api/incidents/INC-1001/close',ops,409,'TERMINAL_STATE');
  const history=await assertApiAudit(f);assert.equal(history.states['INC-1001'].at(-1),'CLOSED');
});

test('safety escalation remains DRAFT and locked until explicit simulated Ops assignment; duplicates preserve scope',async t=>{
  const f=await fixture(t),{db}=f;
  const initial=await f.ok('GET','/api/incidents/INC-1002');assert.equal(initial.handoffs[0].status,'DRAFT');assert.equal(initial.handoffs[0].assigned_tech_name,null);
  const before=count(db,'check_executions','inc_seed_1002');
  await f.deny('POST','/api/incidents/INC-1002/checks',{...partner,check_id:'CHK_LED_STATUS',outcome:'PASS'},409,'SAFETY_LOCKED');assert.equal(count(db,'check_executions','inc_seed_1002'),before);
  await f.deny('POST','/api/incidents/INC-1002/assign-tech',{assigned_by:'Synthetic agent',assigned_by_role:'agent',technician_name:'Synthetic technician'},400,'VALIDATION_ERROR');
  const report={station_id:'STN-NCR-02',affected_bay_ids:['B1'],category:'THERMAL_ALERT',title:'Repeated simulated thermal report',description:'Synthetic report of existing safety scope.',reporter_role:'driver',reporter_name:'Synthetic driver'};
  const first=await f.request('POST','/api/incidents',report,'demo-safety-duplicate');assert.equal(first.status,200);assert.equal(first.body.data.duplicate,true);assert.equal(first.body.data.incident.code,'INC-1002');
  const retry=await f.request('POST','/api/incidents',report,'demo-safety-duplicate');assert.equal(retry.status,200);assert.equal(retry.headers.get('idempotency-replayed'),'true');assert.deepEqual(retry.body,first.body);assert.equal(state(db,'inc_seed_1002').duplicate_count,2);assert.equal(count(db,'incidents'),3);
  const assigned=await f.ok('POST','/api/incidents/INC-1002/assign-tech',{assigned_by:'Synthetic ops',assigned_by_role:'ops',technician_name:'Synthetic technician'});assert.equal(assigned.incident.state,'TECH_ASSIGNED');
  const detail=await f.ok('GET','/api/incidents/INC-1002');assert.equal(detail.incident.safety_locked,true);assert.equal(detail.handoffs[0].assigned_tech_name,'Synthetic technician');assert.equal(detail.handoffs[0].status,'ASSIGNED');
  for(const code of ['B1','B2'])assert.equal(bay(db,'STN-NCR-02',code),'LOCKED_SAFETY');await assertApiAudit(f);
});

test('failed and stale verification cannot close; a newer fresh attempt invalidates even the earlier fresh review ID',async t=>{
  const f=await fixture(t),{db}=f;const incident='INC-1003',route='/api/incidents/'+incident;
  await f.deny('POST',route+'/close',ops,409,'CLOSURE_GATE_BLOCKED');
  const stale=await f.ok('POST',route+'/verify',{...tech,mode:'FORCE_STALE'});assert.equal(stale.verification_check.result,'PASS');assert.equal(stale.gate.allowed,false);assert.equal(stale.gate.is_fresh,false);
  await f.deny('POST',route+'/close',ops,409,'CLOSURE_GATE_BLOCKED');assert.equal(bay(db,'STN-NCR-03','B1'),'UNAVAILABLE');
  const repair=async()=>{await f.ok('POST',route+'/repair-evidence',{...tech,summary:'Synthetic completed repair evidence',ready_for_verification:true});await pause(3);};
  await repair();await f.ok('POST','/api/simulate/telemetry',{station_id:'STN-NCR-03',bay_id:'B1',preset:'HEALTHY'},201);
  const first=await f.ok('POST',route+'/verify',{...tech,mode:'AUTO'});assert.equal(first.gate.allowed,true);assert.equal(first.gate.is_fresh,true);assert.equal(first.incident.state,'VERIFIED');
  const reject=await f.ok('POST',route+'/confirm',confirm(first.verification_check.id,'REJECT',false));assert.equal(reject.incident.state,'IN_REPAIR');assert.equal(reject.closure_gate.allowed,false);
  await repair();const second=await f.ok('POST',route+'/verify',{...tech,mode:'AUTO'});assert.equal(second.gate.allowed,true);assert.notEqual(second.verification_check.id,first.verification_check.id);
  assert.ok(Date.now()-Date.parse(first.verification_check.observed_at)<CONFIG.MAX_VERIFICATION_CHECK_AGE_MS);
  const n=count(db,'human_confirmations','inc_seed_1003');await f.deny('POST',route+'/confirm',confirm(first.verification_check.id),409,'STALE_CONFIRMATION');assert.equal(count(db,'human_confirmations','inc_seed_1003'),n);
  await f.deny('POST',route+'/close',ops,409,'CLOSURE_GATE_BLOCKED');
  await f.ok('POST',route+'/confirm',confirm(second.verification_check.id));await f.ok('POST',route+'/close',ops);assert.equal(state(db,'inc_seed_1003').state,'CLOSED');assert.equal(bay(db,'STN-NCR-03','B1'),'AVAILABLE');await assertApiAudit(f);
});


test('safety-locked bay release requires assigned technician completion and healthy fresh evidence for every affected bay',async t=>{
  const f=await fixture(t),{db}=f,route='/api/incidents/INC-1002';
  const assignedName='Synthetic assigned technician';
  const assigned={actor_role:'technician',actor_name:assignedName};
  await f.ok('POST',route+'/assign-tech',{assigned_by:'Synthetic ops',assigned_by_role:'ops',technician_name:assignedName});
  await f.ok('POST',route+'/start-repair',{...assigned,note:'Synthetic repair started'});
  const n=count(db,'evidence','inc_seed_1002');
  await f.deny('POST',route+'/repair-evidence',{actor_role:'technician',actor_name:'Synthetic unassigned technician',summary:'Synthetic claim of completion',ready_for_verification:true},409,'TECHNICIAN_EVIDENCE_REQUIRED');
  assert.equal(count(db,'evidence','inc_seed_1002'),n);
  await f.ok('POST',route+'/repair-evidence',{...assigned,summary:'Synthetic assigned completion evidence',ready_for_verification:true});await pause(3);
  await f.ok('POST','/api/simulate/telemetry',{station_id:'STN-NCR-02',bay_id:'B1',preset:'HEALTHY'},201);
  const partial=await f.ok('POST',route+'/verify',{...assigned,mode:'AUTO'});assert.equal(partial.gate.allowed,false);assert.equal(partial.verification_check.result,'FAIL');
  await f.deny('POST',route+'/close',ops,409,'CLOSURE_GATE_BLOCKED');
  for(const code of ['B1','B2'])assert.equal(bay(db,'STN-NCR-02',code),'LOCKED_SAFETY');
  await f.ok('POST','/api/simulate/telemetry',{station_id:'STN-NCR-02',bay_id:'B2',preset:'HEALTHY'},201);
  await f.ok('POST',route+'/repair-evidence',{...assigned,summary:'Synthetic completed full-scope review',ready_for_verification:true});await pause(3);
  const valid=await f.ok('POST',route+'/verify',{...assigned,mode:'AUTO'});assert.equal(valid.gate.allowed,true);assert.equal(valid.incident.state,'VERIFIED');
  assert.equal(state(db,'inc_seed_1002').safety_locked,1);
  await f.deny('POST',route+'/close',ops,409,'CLOSURE_GATE_BLOCKED');
  for(const code of ['B1','B2'])assert.equal(bay(db,'STN-NCR-02',code),'LOCKED_SAFETY');
  await f.ok('POST',route+'/confirm',confirm(valid.verification_check.id));await f.ok('POST',route+'/close',ops);
  assert.equal(state(db,'inc_seed_1002').safety_locked,0);assert.equal(state(db,'inc_seed_1002').state,'CLOSED');
  for(const code of ['B1','B2'])assert.equal(bay(db,'STN-NCR-02',code),'AVAILABLE');await assertApiAudit(f);
});

test('hash-valid illegal history causes actual HTTP readiness and mutation denial without further audit edits',async t=>{
  const f=await fixture(t),{db}=f;
  appendAuditEvent(db,{incidentId:'inc_seed_1001',eventType:'FIXTURE_ILLEGAL',fromState:'GUIDED_CHECKS',toState:'CLOSED',actorRole:'system',actorName:'Synthetic fixture',payload:{}});
  const n=count(db,'audit_events');const health=await f.ok('GET','/api/health');assert.equal(health.audit_chain.hash_valid,true);assert.equal(health.audit_chain.semantic_history.valid,false);
  await f.deny('GET','/api/ready',undefined,503,'NOT_READY');await f.deny('POST','/api/incidents/INC-1001/checks',{...partner,check_id:'CHK_LED_STATUS',outcome:'PASS'},409,'AUDIT_CHAIN_INVALID');assert.equal(count(db,'audit_events'),n);assert.equal(state(db,'inc_seed_1001').state,'GUIDED_CHECKS');
});

test('confirmed disk reset preserves prior chain and evidence; same-key replay creates only one new generation',async t=>{
  const f=await fixture(t,{disk:true}),{db,dbPath,temp}=f;
  await f.ok('POST','/api/simulate/telemetry',{station_id:'STN-NCR-05',bay_id:'B1',preset:'STALE',age_minutes:40},201);
  const before=replay(db),priorRows=db.prepare('SELECT * FROM telemetry_snapshots ORDER BY rowid').all();
  await f.deny('POST','/api/demo/reset',{...RESET,actor_role:'agent'},409,'RESET_REQUIRES_NEW_GENERATION');
  const first=await f.request('POST','/api/demo/reset',RESET,'demo-owned-reset');assert.equal(first.status,200);assert.equal(first.body.data.history_preserved,true);assert.equal(first.body.data.previous_audit_head,before.head);
  const second=await f.request('POST','/api/demo/reset',RESET,'demo-owned-reset');assert.equal(second.status,200);assert.equal(second.headers.get('idempotency-replayed'),'true');assert.deepEqual(second.body,first.body);
  const dirs=fs.readdirSync(temp).filter(n=>n.startsWith('stationpulse-generation-'));assert.deepEqual(dirs,[first.body.data.generation_id]);
  const original=new DatabaseSync(dbPath,{readOnly:true});try{assert.deepEqual(replay(original),before);assert.deepEqual(original.prepare('SELECT * FROM telemetry_snapshots ORDER BY rowid').all(),priorRows);}finally{original.close();}
  const fresh=new DatabaseSync(path.join(temp,dirs[0],'stationpulse.db'),{readOnly:true});try{const chain=replay(fresh);assert.equal(chain.count,15);assert.equal(chain.head,first.body.data.audit_chain.head_hash);assert.equal(count(fresh,'telemetry_snapshots'),6);assert.deepEqual(Object.keys(chain.states),['INC-1001','INC-1002','INC-1003']);}finally{fresh.close();}
  const ready=await f.ok('GET','/api/ready');assert.equal(ready.audit_chain.head_hash,first.body.data.audit_chain.head_hash);
});
