import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initDatabase, withTransaction, appendAuditEvent } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { TOOL_DEFINITIONS, invokeTool } from '../src/agent/tools.js';
import { validateSchema } from '../src/shared/schemas.js';
import contract from '../docs/recovery-contract.json' with { type: 'json' };
import { CONFIG } from '../src/config.js';
CONFIG.DEMO_MODE = true;

const id='inc_seed_1001';
const station='STN-NCR-01';
function setup(t){
  const db=initDatabase(':memory:');
  seedDatabase(db);
  t.after(()=>db.close());
  return db;
}
function attempt(db,toolName,input,context={}){
  const before=db.prepare('SELECT count(*) n FROM tool_invocations').get().n;
  const result=invokeTool(db,{toolName,input,...context});
  const count=db.prepare('SELECT count(*) n FROM tool_invocations').get().n;
  assert.equal(count,before+1);
  const row=db.prepare('SELECT * FROM tool_invocations ORDER BY rowid DESC LIMIT 1').get();
  assert.equal(row.validation_ok,Number(result.ok));
  assert.equal(row.tool_name,result.tool_name);
  assert.ok(Buffer.byteLength(row.input_json,'utf8')<=16384);
  assert.ok(Buffer.byteLength(row.output_json,'utf8')<=16384);
  if(!result.ok){
    assert.equal(row.output_json,'null');
    assert.ok(result.error.length<=1024);
    assert.equal(result.error,row.error_message);
  }
  if(contract.tools[toolName]&&Object.hasOwn(contract.tools,toolName)){
    assert.equal(validateSchema(contract.tools[toolName][result.ok?'success':'failure'],result).ok,true);
  }
  return {result,row};
}
const draft=(overrides={})=>({incident_id:id,priority:'P2_URGENT',reason:'Synthetic unresolved issue',...overrides});
const bayUpdate=(overrides={})=>({station_id:station,bay_ids:['B2'],status:'UNAVAILABLE',reason:'Synthetic case',...overrides});
const toolInput=()=>[
  ['read_station_telemetry',{station_id:station,bay_id:'B2'}, {incidentId:id}],
  ['get_approved_checks',{category:'CONNECTOR_ISSUE'}, {incidentId:id}],
  ['record_check_result',{incident_id:id,check_id:'CHK_LED_STATUS',outcome:'PASS',actor_name:'Synthetic Reviewer',actor_role:'partner'}, {incidentId:id,actorRole:'partner'}],
  ['update_bay_availability',bayUpdate(),{incidentId:id}],
  ['find_driver_alternatives',{origin_station_id:station},{incidentId:id}],
  ['prepare_technician_handoff',draft(),{incidentId:id}],
  ['run_health_verification_check',{incident_id:id,station_id:station,bay_ids:['B2'],mode:'FORCE_PASS'}, {incidentId:id,actorRole:'technician'}]
];
test('seven success and failure envelopes conform to frozen contract, exactly one bounded log each',t=>{
  const db=setup(t);
  for(const [name,input,context] of toolInput()){
    if(name==='run_health_verification_check') withTransaction(db,()=>{
      db.prepare("UPDATE incidents SET state='VERIFYING' WHERE id=?").run(id);
      appendAuditEvent(db,{incidentId:id,eventType:'STATE_CHANGED',fromState:'GUIDED_CHECKS',toState:'VERIFYING',actorRole:'system',actorName:'Synthetic test fixture'});
    });
    assert.equal(attempt(db,name,{...input,unexpected:'synthetic'},context).result.ok,false,name);
    const res=attempt(db,name,input,context).result;
    assert.equal(res.ok,true,name+': '+res.error);
  }
});
test('malformed JSON, inherited properties, sparse arrays and getter properties fail without invocation',t=>{
  const db=setup(t);
  const protoInput=Object.create({station_id:station});
  const polluted=JSON.parse('{"station_id":"STN-NCR-01","__proto__":{"injected":true}}');
  let accessed=0;
  const getter={get station_id(){accessed++;return station;}};
  const circular={station_id:station};circular.extra=circular;
  for(const input of [null,undefined,protoInput,polluted,getter,circular,{station_id:NaN},{station_id:Symbol('id')}]){
    assert.equal(attempt(db,'read_station_telemetry',input).result.ok,false);
  }
  assert.equal(accessed,0);
  assert.equal(attempt(db,'update_bay_availability',bayUpdate({bay_ids:new Array(2)}),{incidentId:id}).result.ok,false);
});
test('unknown and malformed tool names and foreign references are bounded and never logged raw',t=>{
  const db=setup(t);
  const marker='FIXTURE_PRIVATE_MARKER';
  const {result,row}=attempt(db,marker.repeat(3000),{token:marker},{incidentId:marker,agentRunId:marker});
  assert.equal(result.tool_name,'unknown');
  assert.equal(row.incident_id,null);
  assert.equal(row.agent_run_id,null);
  assert.equal(JSON.stringify(row).includes(marker),false);
  assert.ok(JSON.parse(row.input_json).invalid_references.incident_id.sha256);
  for(const name of ['constructor','__proto__','toString',{},null]) assert.equal(attempt(db,name,{}).result.ok,false);
  assert.equal(attempt(db,'read_station_telemetry',{station_id:station},{incidentId:id,agentRunId:'run_1002_esc'}).result.ok,false);
});
test('input/output logs redact arbitrary strings; oversized Unicode input has truthful byte summary',t=>{
  const db=setup(t);
  const marker='FIXTURE_SECRET_VALUE';
  const payload={...bayUpdate(),reason:marker};
  const {result,row}=attempt(db,'update_bay_availability',payload,{incidentId:id});
  assert.equal(result.ok,true);
  assert.equal(JSON.stringify(row).includes(marker),false);
  assert.equal(JSON.parse(row.input_json).reason,'[REDACTED]');
  assert.equal(JSON.parse(row.output_json).reason,'[REDACTED]');
  const large={station_id:station,extra:'😀\"\\\u0003'.repeat(4000)};
  const oversized=attempt(db,'read_station_telemetry',large);
  assert.equal(oversized.result.ok,false);
  const summary=JSON.parse(oversized.row.input_json);
  assert.equal(summary.truncated,true);
  assert.equal(summary.original_length,Buffer.byteLength(JSON.stringify(large),'utf8'));
});
test('schema-invalid output rolls back simulated mutation and has one failure log',t=>{
  const db=setup(t);
  db.prepare("UPDATE bays SET status='UNEXPECTED' WHERE station_id=? AND bay_code='B2'").run(station);
  const before=db.prepare("SELECT status,status_reason,updated_at FROM bays WHERE station_id=? AND bay_code='B2'").get(station);
  const {result}=attempt(db,'update_bay_availability',bayUpdate(),{incidentId:id});
  assert.equal(result.ok,false);
  assert.match(result.error,/output validation/);
  assert.deepEqual(db.prepare("SELECT status,status_reason,updated_at FROM bays WHERE station_id=? AND bay_code='B2'").get(station),before);
});
test('log insertion failure rolls back write; failure-only retry is exactly once',t=>{
  const db=setup(t);
  db.exec("CREATE TRIGGER fixture_fail_success BEFORE INSERT ON tool_invocations WHEN NEW.validation_ok=1 BEGIN SELECT RAISE(ABORT,'FIXTURE_PRIVATE_ERROR'); END");
  const before=db.prepare("SELECT status,status_reason,updated_at FROM bays WHERE station_id=? AND bay_code='B2'").get(station);
  const {result,row}=attempt(db,'update_bay_availability',bayUpdate({status:'DEGRADED'}),{incidentId:id});
  assert.equal(result.ok,false);
  assert.equal(JSON.stringify(row).includes('FIXTURE_PRIVATE_ERROR'),false);
  assert.deepEqual(db.prepare("SELECT status,status_reason,updated_at FROM bays WHERE station_id=? AND bay_code='B2'").get(station),before);
});
test('nested transaction rollback converts success to failure and preserves exactly one invocation row',t=>{
  const db=setup(t);
  const before=db.prepare('SELECT count(*) n FROM tool_invocations').get().n;
  const prior=db.prepare("SELECT status FROM bays WHERE station_id=? AND bay_code='B2'").get(station).status;
  assert.throws(()=>withTransaction(db,()=>{
    assert.throws(()=>withTransaction(db,()=>{
      assert.equal(invokeTool(db,{toolName:'update_bay_availability',input:bayUpdate({status:'DEGRADED'}),incidentId:id}).ok,true);
      throw new Error('inner failure');
    }));
    assert.equal(db.prepare('SELECT count(*) n FROM tool_invocations').get().n,before+1);
    assert.equal(invokeTool(db,{toolName:'read_station_telemetry',input:{station_id:station,extra:true}}).ok,false);
    throw new Error('outer failure');
  }));
  assert.equal(db.prepare('SELECT count(*) n FROM tool_invocations').get().n,before+2);
  const rows=db.prepare('SELECT validation_ok,error_message,output_json FROM tool_invocations ORDER BY rowid DESC LIMIT 2').all();
  assert.equal(rows.every(row=>row.validation_ok===0&&row.output_json==='null'),true);
  assert.ok(rows.some(row=>row.error_message.includes('transaction rolled back')));
  assert.ok(rows.some(row=>row.error_message.includes('input validation failed')));
  assert.equal(db.prepare("SELECT status FROM bays WHERE station_id=? AND bay_code='B2'").get(station).status,prior);
});
test('DRAFT replay reuses one id, locked priority cannot downgrade, assigned handoff cannot be replaced',t=>{
  const db=setup(t);
  const first=attempt(db,'prepare_technician_handoff',draft(),{incidentId:id}).result.output;
  const second=attempt(db,'prepare_technician_handoff',draft(),{incidentId:id}).result.output;
  assert.deepEqual(first,second);
  assert.equal(db.prepare('SELECT count(*) n FROM handoffs WHERE incident_id=?').get(id).n,1);
  const hazard='inc_seed_1002';
  const upgraded=attempt(db,'prepare_technician_handoff',draft({incident_id:hazard,priority:'P3_STANDARD'}),{incidentId:hazard}).result.output;
  assert.equal(upgraded.priority,'P1_SAFETY');
  assert.equal(upgraded.handoff_id,'ho_seed_1002');
  db.prepare("UPDATE handoffs SET status='ASSIGNED',assigned_tech_name='Synthetic technician' WHERE id=?").run(first.handoff_id);
  assert.equal(attempt(db,'prepare_technician_handoff',draft(),{incidentId:id}).result.ok,false);
  assert.equal(db.prepare('SELECT count(*) n FROM handoffs WHERE incident_id=?').get(id).n,1);
});
test('tool definitions export only guarded handlers and immutable schemas; forged actor and cross-station rejected',t=>{
  const db=setup(t);
  const published=TOOL_DEFINITIONS.find(t=>t.name==='update_bay_availability');
  assert.throws(()=>{published.inputSchema.additionalProperties=true;});
  assert.equal(published.handler(db,bayUpdate({status:'AVAILABLE',verification_passed:true}),{incidentId:id}).ok,false);
  assert.equal(attempt(db,'get_approved_checks',{category:'THERMAL_ALERT'},{incidentId:'inc_seed_1002'}).result.ok,false);
  assert.equal(attempt(db,'read_station_telemetry',{station_id:'STN-NCR-04'},{incidentId:id}).result.ok,false);
  const wrongBay=attempt(db,'read_station_telemetry',{station_id:station,bay_id:'missing'},{incidentId:id}).result.output;
  assert.equal(wrongBay.bay_matched,false);
  assert.equal(wrongBay.fresh,false);
  assert.equal(attempt(db,'record_check_result',toolInput()[2][1],{incidentId:id,actorRole:'agent'}).result.ok,false);
});

test('non-simulated telemetry is not returned or accepted as check evidence; non-simulated station is denied',t=>{
  const db=setup(t);
  db.prepare("UPDATE telemetry_snapshots SET is_simulated=0 WHERE station_id=? AND bay_code='B2'").run(station);
  const read=attempt(db,'read_station_telemetry',{station_id:station,bay_id:'B2'},{incidentId:id}).result;
  assert.equal(read.ok,true);
  assert.equal(read.output.telemetry,null);
  assert.equal(read.output.fresh,false);
  assert.equal(attempt(db,'get_approved_checks',{category:'CONNECTOR_ISSUE'},{incidentId:id}).result.ok,false);
  const record=toolInput()[2][1];
  assert.equal(attempt(db,'record_check_result',record,{incidentId:id,actorRole:'partner'}).result.ok,false);
  db.prepare("UPDATE stations SET is_simulated=0 WHERE id=?").run(station);
  assert.equal(attempt(db,'read_station_telemetry',{station_id:station}).result.ok,false);
  assert.equal(attempt(db,'update_bay_availability',bayUpdate(),{incidentId:id}).result.ok,false);
  const alternatives=attempt(db,'find_driver_alternatives',{origin_station_id:'STN-NCR-04'}).result.output;
  assert.equal(alternatives.alternatives.some(x=>x.station_id===station),false);
});
test('direct tool mutation refuses a hash-valid but semantically invalid audit history',t=>{
  const db=setup(t);
  db.prepare("UPDATE incidents SET state='VERIFYING' WHERE id=?").run(id);
  const r=attempt(db,'update_bay_availability',bayUpdate({status:'DEGRADED'}),{incidentId:id}).result;
  assert.equal(r.ok,false);
  assert.match(r.error,/audit integrity/);
  const nested=withTransaction(db,()=>attempt(db,'update_bay_availability',bayUpdate({status:'DEGRADED'}),{incidentId:id})).result;
  assert.equal(nested.ok,false);
  assert.match(nested.error,/audit integrity/);
  assert.equal(db.prepare("SELECT status FROM bays WHERE station_id=? AND bay_code='B2'").get(station).status,'UNAVAILABLE');
});

test('AUTO verification fails for fresh station-wide hazard despite nominal simulated affected bay',t=>{
  const db=setup(t);
  withTransaction(db,()=>{
    db.prepare("UPDATE incidents SET state='VERIFYING' WHERE id=?").run(id);
    appendAuditEvent(db,{incidentId:id,eventType:'STATE_CHANGED',fromState:'GUIDED_CHECKS',toState:'VERIFYING',actorRole:'system',actorName:'Synthetic test fixture'});
  });
  db.prepare("UPDATE telemetry_snapshots SET output_voltage_v=58, output_current_a=14,error_code=NULL, observed_at=? WHERE station_id=? AND bay_code='B2'").run(new Date(Date.now()-1000).toISOString(),station);
  const payload={incident_id:id,station_id:station,bay_ids:['B2'],mode:'AUTO'};
  assert.equal(attempt(db,'run_health_verification_check',payload,{incidentId:id}).result.output.result,'PASS');
  db.prepare(`INSERT INTO telemetry_snapshots
      (id,station_id,bay_code,mains_voltage_v,mains_frequency_hz,output_voltage_v,output_current_a,ambient_temp_c,pack_temp_c,error_code,network_status,observed_at,is_simulated)
      VALUES ('fixture_aggregate',?,NULL,230,50,58,14,30,50,NULL,'CONNECTED',?,1)`).run(station,new Date().toISOString());
  assert.equal(attempt(db,'run_health_verification_check',payload,{incidentId:id}).result.output.result,'FAIL');
  db.prepare("UPDATE telemetry_snapshots SET pack_temp_c=31,observed_at=? WHERE id='fixture_aggregate'").run(new Date(Date.now()-16*60000).toISOString());
  assert.equal(attempt(db,'run_health_verification_check',payload,{incidentId:id}).result.output.result,'FAIL');
});
test('hazard-derived draft is P1 and telemetry snapshot is bound to affected scope',t=>{
  const db=setup(t);
  db.prepare("UPDATE telemetry_snapshots SET pack_temp_c=50 WHERE station_id=? AND bay_code='B2'").run(station);
  db.prepare("UPDATE telemetry_snapshots SET observed_at=? WHERE station_id=? AND bay_code='B1'").run(new Date().toISOString(),station);
  const res=attempt(db,'prepare_technician_handoff',draft({priority:'P3_STANDARD'}),{incidentId:id}).result;
  assert.equal(res.ok,true);
  assert.equal(res.output.priority,'P1_SAFETY');
  assert.equal(res.output.dossier.telemetry_snapshot.id,'tel_seed_01');
});
test('credential-looking synthetic text is rejected before any persistent write',t=>{
  const db=setup(t);
  const marker='FIXTURE_CREDENTIAL_DO_NOT_PERSIST';
  const before=db.prepare('SELECT count(*) n FROM handoffs WHERE incident_id=?').get(id).n;
  const r=attempt(db,'prepare_technician_handoff',draft({reason:'api_key='+marker}),{incidentId:id});
  assert.equal(r.result.ok,false);
  assert.equal(JSON.stringify(r.row).includes(marker),false);
  assert.equal(db.prepare('SELECT count(*) n FROM handoffs WHERE incident_id=?').get(id).n,before);
  const count=db.prepare('SELECT count(*) n FROM check_executions WHERE incident_id=?').get(id).n;
  const c=attempt(db,'record_check_result',{...toolInput()[2][1],note:'ｐａｓｓｗｏｒｄ='+marker},{incidentId:id,actorRole:'partner'});
  assert.equal(c.result.ok,false);
  assert.equal(db.prepare('SELECT count(*) n FROM check_executions WHERE incident_id=?').get(id).n,count);
  assert.equal(JSON.stringify(c.row).includes(marker),false);
});

test('malformed invocation envelope creates one bounded unknown failure without invoking accessors',t=>{
  const db=setup(t);
  let getterCalled=0;
  const envelopes=[null,undefined,[],{},Object.create({toolName:'read_station_telemetry'}),
    {toolName:'read_station_telemetry',input:{station_id:station},extra:true},
    {get toolName(){getterCalled++;return 'read_station_telemetry';},input:{station_id:station}}];
  for(const envelope of envelopes){
    const before=db.prepare('SELECT count(*) n FROM tool_invocations').get().n;
    const result=invokeTool(db,envelope);
    assert.equal(result.ok,false);
    assert.equal(result.tool_name,'unknown');
    assert.equal(db.prepare('SELECT count(*) n FROM tool_invocations').get().n,before+1);
  }
  assert.equal(getterCalled,0);
  const def=TOOL_DEFINITIONS.find(x=>x.name==='read_station_telemetry');
  const before=db.prepare('SELECT count(*) n FROM tool_invocations').get().n;
  assert.equal(def.handler(db,{station_id:station},{get incidentId(){getterCalled++;return id;}}).ok,false);
  assert.equal(db.prepare('SELECT count(*) n FROM tool_invocations').get().n,before+1);
  assert.equal(getterCalled,0);
});
