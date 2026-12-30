import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG } from '../src/config.js';
import { appendAuditEvent, computeAuditHash, initDatabase, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createIncident, executeCheck, getIncidentBundle } from '../src/services/incident-service.js';
import { invokeTool } from '../src/agent/tools.js';

const fixture=t=>{const db=initDatabase(':memory:');seedDatabase(db);t.after(()=>db.close());return db;};
const payload={station_id:'STN-NCR-04',affected_bay_ids:['B1'],category:'CONNECTOR_ISSUE',title:'Synthetic simultaneous report',description:'Connector status review',reporter_role:'partner',reporter_name:'Synthetic partner'};
const bay=(db)=>db.prepare("SELECT status FROM bays WHERE id='STN-NCR-04:B1'").get().status;
const incident=(db)=>db.prepare('SELECT * FROM incidents WHERE station_id=? AND category=?').get(payload.station_id,payload.category);

function mockProvider(t){
  const original={LLM_PROVIDER:CONFIG.LLM_PROVIDER,OPENAI_API_KEY:CONFIG.OPENAI_API_KEY,LLM_TIMEOUT_MS:CONFIG.LLM_TIMEOUT_MS};
  Object.assign(CONFIG,{LLM_PROVIDER:'openai',OPENAI_API_KEY:'FIXTURE_MOCK_API_KEY',LLM_TIMEOUT_MS:1000});
  t.after(()=>Object.assign(CONFIG,original));
}

const validResponse=()=>new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({cause_order:[1,0]})}}]}));

test('simultaneous distinct reports converge to one triaged incident, retaining duplicate evidence',async t=>{
  const db=fixture(t);
  const first=createIncident(db,payload);
  assert.equal(bay(db),'UNAVAILABLE');
  const result=await Promise.all([first,...Array.from({length:31},()=>createIncident(db,payload))]);
  assert.equal(result.filter(x=>!x.duplicate).length,1);
  assert.equal(new Set(result.map(x=>x.incident.id)).size,1);
  assert.ok(result.every(x=>x.incident.state==='GUIDED_CHECKS'));
  const row=incident(db);
  assert.equal(row.duplicate_count,31);
  assert.equal(db.prepare("SELECT count(*) n FROM evidence WHERE incident_id=? AND type='DUPLICATE_REPORT'").get(row.id).n,31);
  assert.equal(bay(db),'UNAVAILABLE');
  assert.equal(verifyAuditChain(db).valid,true);
  assert.equal(verifyAuditHistory(db).valid,true);
});

test('critical duplicate during pending provider triage escalates immediately and stale result cannot reverse lock',async t=>{
  const db=fixture(t);mockProvider(t);
  let entered,release;
  const wait=new Promise(resolve=>entered=resolve),blocked=new Promise(resolve=>release=resolve);
  t.mock.method(globalThis,'fetch',async()=>{entered();await blocked;return validResponse();});
  const pending=createIncident(db,payload);
  await wait;
  assert.equal(bay(db),'UNAVAILABLE');
  const duplicate=await createIncident(db,{...payload,title:'Synthetic smoke observed',description:'Smoke from simulated bay'});
  assert.equal(duplicate.duplicate,true);
  assert.equal(duplicate.incident.state,'ESCALATED');
  assert.equal(duplicate.incident.safety_locked,true);
  assert.equal(bay(db),'LOCKED_SAFETY');
  release();
  const first=await pending;
  assert.equal(first.incident.state,'ESCALATED');
  assert.equal(first.incident.safety_locked,true);
  assert.equal(db.prepare("SELECT count(*) n FROM handoffs WHERE incident_id=? AND status='DRAFT'").get(first.incident.id).n,1);
  assert.equal(verifyAuditChain(db).valid,true);
  assert.equal(verifyAuditHistory(db).valid,true);
});

test('initial critical simulated report locks and prepares draft before any advisory provider request',async t=>{
  const db=fixture(t);mockProvider(t);
  const fetch=t.mock.method(globalThis,'fetch',async()=>{throw new Error('provider must not be called');});
  const critical=await createIncident(db,{...payload,title:'Synthetic smoke observed',description:'Smoke from simulated bay'});
  assert.equal(fetch.mock.callCount(),0);
  assert.equal(critical.incident.state,'ESCALATED');
  assert.equal(critical.incident.safety_locked,true);
  assert.equal(bay(db),'LOCKED_SAFETY');
  assert.ok(critical.incident.active_handoff_id);
  assert.equal(verifyAuditChain(db).valid,true);
  assert.equal(verifyAuditHistory(db).valid,true);
});

test('bounded incident read windows retain latest verification, latest per-check and scoped telemetry; full history remains',t=>{
  const db=fixture(t),id='inc_seed_1001';
  const before=db.prepare('SELECT count(*) n FROM evidence WHERE incident_id=?').get(id).n;
  const now=new Date().toISOString();
  const evidence=db.prepare("INSERT INTO evidence(id,incident_id,type,actor_role,actor_name,summary,payload_json,created_at) VALUES(?,?,'SYSTEM_NOTE','system','Synthetic fixture',?,?,?)");
  const checks=db.prepare("INSERT INTO check_executions(id,incident_id,check_id,title,instruction,outcome,actor_role,actor_name,note,observed_at) VALUES(?,?,?,'Synthetic check','Simulation only','PASS','partner','Synthetic partner',?,?)");
  const telemetry=db.prepare("INSERT INTO telemetry_snapshots(id,station_id,bay_code,mains_voltage_v,mains_frequency_hz,output_voltage_v,output_current_a,ambient_temp_c,pack_temp_c,error_code,network_status,observed_at,is_simulated) VALUES(?,'STN-NCR-01','B1',230,50,58,14,29,30,NULL,'CONNECTED',?,1)");
  checks.run('fixture-older-exact',id,'CHK_LED_STATUS','original latest for LED',now);
  for(let i=0;i<150;i++){
    evidence.run(`window-e-${i}`,id,'x'.repeat(900),JSON.stringify({note:'y'.repeat(800)}),now);
    checks.run(`window-c-${i}`,id,'CHK_RESEAT_CONNECTOR_OFF','z'.repeat(1000),now);
    telemetry.run(`window-t-${i}`,now);
  }
  const bundle=getIncidentBundle(db,id);
  assert.equal(bundle.history_window.evidence.truncated,true);
  assert.equal(bundle.history_window.check_executions.truncated,true);
  assert.ok(bundle.history_window.evidence.bytes<=64*1024);
  assert.ok(bundle.history_window.check_executions.bytes<=64*1024);
  assert.ok(bundle.check_executions.some(c=>c.id==='fixture-older-exact'));
  assert.ok(bundle.check_executions.some(c=>c.id==='window-c-149'));
  assert.ok(bundle.telemetry.some(sample=>sample.bay_code==='B2'));
  assert.ok(bundle.telemetry.length<=20);
  assert.equal(bundle.guided_check_gate.allowed,true);
  assert.equal(db.prepare('SELECT count(*) n FROM evidence WHERE incident_id=?').get(id).n,before+150);
  assert.equal(db.prepare('SELECT count(*) n FROM check_executions WHERE incident_id=?').get(id).n,151);
  assert.equal(verifyAuditChain(db).valid,true);
  assert.equal(verifyAuditHistory(db).valid,true);
});

test('audit append ignores a drifted SQLite sequence counter; actual contiguous sequence corruption is detected',t=>{
  const db=fixture(t);
  const before=verifyAuditChain(db);
  db.prepare('UPDATE sqlite_sequence SET seq=1000 WHERE name=?').run('audit_events');
  appendAuditEvent(db,{eventType:'SYNTHETIC_SEQUENCE_CHECK',actorRole:'system',actorName:'Synthetic fixture'});
  const good=verifyAuditChain(db);
  assert.equal(good.valid,true);
  assert.equal(good.total_events,before.total_events+1);
  const createdAt=new Date().toISOString(),eventId='fixture-gap',eventType='SYNTHETIC_SEQUENCE_GAP',actorRole='system',actorName='Synthetic fixture',payloadJson='{}';
  const hash=computeAuditHash({prevHash:good.head_hash,eventId,eventType,actorRole,actorName,payloadJson,createdAt});
  db.prepare('INSERT INTO audit_events(event_id,event_type,actor_role,actor_name,payload_json,prev_hash,event_hash,created_at) VALUES(?,?,?,?,?,?,?,?)').run(eventId,eventType,actorRole,actorName,payloadJson,good.head_hash,hash,createdAt);
  const invalid=verifyAuditChain(db);
  assert.equal(invalid.valid,false);
  assert.match(invalid.reason,/Non-contiguous audit sequence/);
  assert.equal(invalid.total_events,good.total_events+1);
});

test('two handles sharing an isolated SQLite generation serialize duplicate admission and latest triage',async t=>{
  const fs=await import('node:fs'),path=await import('node:path'),os=await import('node:os');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'stationpulse-integrity-two-handles-'));
  const db1=initDatabase(path.join(dir,'fixture.db'));seedDatabase(db1);
  const db2=initDatabase(path.join(dir,'fixture.db'));
  t.after(()=>{db2.close();db1.close();fs.rmSync(dir,{recursive:true,force:true});});
  const replies=await Promise.all([createIncident(db1,payload),createIncident(db2,payload)]);
  assert.equal(replies.filter(r=>r.duplicate).length,1);
  assert.equal(replies[0].incident.id,replies[1].incident.id);
  assert.ok(replies.every(r=>r.incident.state==='GUIDED_CHECKS'));
  assert.equal(incident(db1).duplicate_count,1);
  assert.equal(bay(db2),'UNAVAILABLE');
  assert.equal(verifyAuditChain(db1).valid,true);
  assert.equal(verifyAuditHistory(db2).valid,true);
});

test('a new different-category incident inherits an existing simulated bay lock even with healthy telemetry',async t=>{
  const db=fixture(t);
  db.prepare("UPDATE telemetry_snapshots SET mains_voltage_v=230,output_voltage_v=58,output_current_a=14,pack_temp_c=30,error_code=NULL,network_status='CONNECTED' WHERE station_id='STN-NCR-02'").run();
  const result=await createIncident(db,{...payload,station_id:'STN-NCR-02',category:'CONNECTOR_ISSUE',title:'Synthetic overlapping connector report',description:'Connector status review'});
  assert.equal(result.duplicate,false);
  assert.equal(result.incident.state,'ESCALATED');
  assert.equal(result.incident.safety_locked,true);
  assert.ok(result.incident.safety_flags.some(flag=>flag.code==='SCOPED_BAY_SAFETY_LOCK'));
  const handoff=db.prepare('SELECT * FROM handoffs WHERE id=?').get(result.incident.active_handoff_id);
  assert.equal(handoff.status,'DRAFT');assert.equal(handoff.priority,'P1_SAFETY');
  assert.equal(db.prepare("SELECT status FROM bays WHERE id='STN-NCR-02:B1'").get().status,'LOCKED_SAFETY');
  assert.equal(verifyAuditChain(db).valid,true);assert.equal(verifyAuditHistory(db).valid,true);
});

test('new overlapping hazard disables earlier guided incident and denies both direct and service check recording',async t=>{
  const db=fixture(t),id='inc_seed_1001';
  const before=db.prepare('SELECT count(*) n FROM check_executions WHERE incident_id=?').get(id).n;
  const hazard=await createIncident(db,{...payload,station_id:'STN-NCR-01',affected_bay_ids:['B2'],category:'THERMAL_ALERT',title:'Synthetic smoke observed',description:'Smoke from simulated bay'});
  assert.equal(hazard.incident.state,'ESCALATED');
  const earlier=getIncidentBundle(db,id);
  assert.equal(earlier.guided_check_gate.allowed,false);
  assert.equal(earlier.guided_check_gate.safety_lock_required,true);
  const check={check_id:'CHK_LED_STATUS',outcome:'PASS',actor_role:'partner',actor_name:'Synthetic partner'};
  assert.equal(invokeTool(db,{toolName:'record_check_result',incidentId:id,actorRole:'partner',input:{incident_id:id,...check}}).ok,false);
  assert.throws(()=>executeCheck(db,id,check),{code:'SAFETY_LOCKED'});
  const row=db.prepare('SELECT state,safety_locked FROM incidents WHERE id=?').get(id);
  assert.equal(row.state,'ESCALATED');assert.equal(row.safety_locked,1);
  assert.equal(db.prepare('SELECT count(*) n FROM check_executions WHERE incident_id=?').get(id).n,before);
  assert.equal(db.prepare("SELECT status FROM bays WHERE id='STN-NCR-01:B2'").get().status,'LOCKED_SAFETY');
  assert.equal(verifyAuditChain(db).valid,true);assert.equal(verifyAuditHistory(db).valid,true);
});
