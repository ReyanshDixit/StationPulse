import test from 'node:test';
import assert from 'node:assert/strict';
import { appendAuditEvent, computeAuditHash, initDatabase, verifyAuditChain, verifyAuditHistory, withTransaction } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { estimateSyntheticRangeKm } from '../src/services/battery-allocation-policy.js';
import { simulateTelemetry } from '../src/services/station-service.js';
import { allocateCustody, batteryLedger, getCustody, recordHandover, openBatteryCase, addCaseEvidence, respondBatteryCase, closeBatteryCase } from '../src/services/battery-custody.js';
import { CONFIG } from '../src/config.js';
CONFIG.DEMO_MODE = true;

const ops={actor_role:'ops',actor_name:'demo-ops'};
const partner={actor_role:'partner',actor_name:'demo-partner'};
const driver={actor_role:'driver',actor_name:'driver-one'};
const unrelated={actor_role:'driver',actor_name:'driver-two'};
const fixture=t=>{const db=initDatabase(':memory:');seedDatabase(db);t.after(()=>db.close());return db;};
const stock=(db,id)=>db.prepare('SELECT * FROM batteries WHERE id=?').get(id);
const bay=(db,id)=>db.prepare('SELECT * FROM bays WHERE id=?').get(id);
const audit=(db)=>verifyAuditChain(db).head_hash;
const assertGood=db=>{assert.equal(verifyAuditChain(db).valid,true);assert.equal(verifyAuditHistory(db).valid,true);assert.doesNotThrow(()=>batteryLedger(db));};
const allocation=(db,id='BAT-101',driver_id='driver-one')=>withTransaction(db,()=>{const row=stock(db,id);return allocateCustody(db,{...partner,battery_id:id,station_id:row.station_id,driver_id,decision:{estimated_range_km:estimateSyntheticRangeKm(row,'light'),required_trip_km:15,load:'light',soc_pct:row.soc_pct,soh_pct:row.soh_pct,cycle_count:row.cycle_count,reason:'Synthetic fixture decision'}});});
const handover=(db,fields)=>recordHandover(db,{...partner,battery_id:'BAT-101',from_holder:'driver:driver-one',to_holder:'station:STN-NCR-04',condition:'OK',respondent:'driver-one',note:'Synthetic return observed',...fields});
const report=(db,fields)=>openBatteryCase(db,{...partner,battery_id:'BAT-101',kind:'MISSING',respondent:'driver-one',note:'Synthetic discrepancy reported',...fields});
const resolve=(db,id,fields)=>closeBatteryCase(db,{...ops,case_id:id,note:'Evidence reviewed without blame',resolution:'UNRESOLVED',...fields});
const evidence=(db,id,n='Synthetic handover observation')=>addCaseEvidence(db,{...partner,case_id:id,note:n});
const response=(db,id,who=driver)=>respondBatteryCase(db,{...who,case_id:id,note:'Synthetic account of the event'});

test('allocation, actual station return, repair custody and stock remain consistent without bay restoration',t=>{
  const db=fixture(t),orig=bay(db,'STN-NCR-01:B1');
  assert.equal(getCustody(db).batteries.length,24);
  const allocated=allocation(db);
  assert.equal(allocated.holder,'driver:driver-one');
  assert.match(allocated.custody_event_id,/^evt_/);
  assert.equal(stock(db,'BAT-101').status,'ISSUED');
  assert.equal(stock(db,'BAT-101').bay_code,null);
  assert.equal(bay(db,orig.id).current_battery_id,null);
  assert.equal(bay(db,orig.id).status,orig.status);
  const after=audit(db);
  assert.throws(()=>allocation(db,'BAT-103'),{code:'CUSTODY_CONFLICT'});
  assert.equal(audit(db),after);
  assert.equal(stock(db,'BAT-103').status,'READY');
  const returned=handover(db);
  assert.equal(returned.outcome,'RECORDED');
  assert.equal(returned.holder,'station:STN-NCR-04');
  assert.equal(stock(db,'BAT-101').station_id,'STN-NCR-04');
  assert.equal(stock(db,'BAT-101').status,'CHARGING');
  assert.equal(stock(db,'BAT-101').bay_code,null);
  assert.equal(getCustody(db,{role:'driver',username:'driver-one'}).batteries.length,0);
  const repair=handover(db,{from_holder:'station:STN-NCR-04',to_holder:'repair:repair-one'});
  assert.equal(repair.holder,'repair:repair-one');
  assert.equal(stock(db,'BAT-101').status,'QUARANTINE');
  const back=handover(db,{from_holder:'repair:repair-one',to_holder:'station:STN-NCR-05'});
  assert.equal(back.status,'QUARANTINE');
  assert.equal(stock(db,'BAT-101').station_id,'STN-NCR-05');
  assertGood(db);
});

test('mismatched handover opens a dispute, records no invented transfer, requires evidence and respondent then Ops closure',t=>{
  const db=fixture(t);allocation(db);
  const mismatch=handover(db,{from_holder:'driver:driver-two'});
  const id=mismatch.case_id;
  assert.equal(mismatch.outcome,'CASE_OPENED');
  assert.equal(mismatch.case.kind,'MISMATCH');
  assert.equal(mismatch.case.reported_from,'driver:driver-two');
  assert.equal(batteryLedger(db).batteries.get('BAT-101').holder,'driver:driver-one');
  assert.equal(stock(db,'BAT-101').status,'QUARANTINE');
  const head=audit(db);
  assert.throws(()=>handover(db),{code:'CUSTODY_CONFLICT'});
  assert.throws(()=>report(db),{code:'CUSTODY_CONFLICT'});
  assert.throws(()=>resolve(db,id),{code:'CASE_REQUIREMENTS'});
  assert.throws(()=>response(db,id),{code:'CASE_REQUIREMENTS'});
  assert.equal(audit(db),head);
  evidence(db,id);
  assert.equal(getCustody(db,{role:'driver',username:'driver-one'}).cases[0].case_id,id);
  assert.equal(getCustody(db,{role:'driver',username:'driver-two'}).cases.length,0);
  assert.equal(getCustody(db,{role:'driver',username:'driver-two'}).batteries.length,0);
  assert.throws(()=>response(db,id,unrelated),{code:'AUTH_FORBIDDEN'});
  assert.equal(response(db,id).case.status,'RESPONDED');
  assert.throws(()=>resolve(db,id,partner),{code:'AUTH_FORBIDDEN'});
  evidence(db,id,'New synthetic evidence added after reply');
  assert.equal(getCustody(db).cases[0].response,null);
  assert.throws(()=>resolve(db,id),{code:'CASE_REQUIREMENTS'});
  response(db,id);
  const closed=resolve(db,id,{resolution:'MISMATCH_CORRECTED'});
  assert.equal(closed.outcome,'CLOSED');assert.equal(closed.case.status,'CLOSED');
  assert.equal(closed.case.resolution,'MISMATCH_CORRECTED');assert.equal(closed.case.closed_by,'demo-ops');
  assert.equal(stock(db,'BAT-101').status,'QUARANTINE');
  assert.equal(batteryLedger(db).batteries.get('BAT-101').holder,'driver:driver-one');
  assert.throws(()=>resolve(db,id),{code:'CUSTODY_CONFLICT'});
  assert.equal(handover(db).status,'QUARANTINE');
  assertGood(db);
});

test('direct missing and damaged reports quarantine actual stock; no fabricated return or ready pack',t=>{
  const db=fixture(t);const before=stock(db,'BAT-101');
  const missing=report(db);
  assert.equal(missing.case.kind,'MISSING');
  assert.equal(batteryLedger(db).batteries.get('BAT-101').holder,'station:STN-NCR-01');
  assert.equal(stock(db,'BAT-101').bay_code,before.bay_code);
  assert.equal(stock(db,'BAT-101').status,'QUARANTINE');
  const damaged=handover(db,{battery_id:'BAT-103',from_holder:'station:STN-NCR-01',to_holder:'repair:repair-one',condition:'DAMAGED'});
  assert.equal(damaged.case.kind,'DAMAGED');assert.equal(stock(db,'BAT-103').status,'QUARANTINE');
  assert.equal(batteryLedger(db).batteries.get('BAT-103').holder,'station:STN-NCR-01');
  assertGood(db);
});

test('strict role, schema, scope, credential and transactional boundaries reject without side effects',t=>{
  const db=fixture(t),head=audit(db),old=stock(db,'BAT-101'),currentBay=bay(db,'STN-NCR-01:B1');
  assert.throws(()=>recordHandover(db,{...partner,battery_id:'BAT-101',from_holder:'station:STN-NCR-01',to_holder:'driver:driver-one',condition:'OK',respondent:'driver-one',note:'Synthetic observation'}),{code:'CUSTODY_CONFLICT'});
  assert.throws(()=>report(db,{...driver}),{code:'AUTH_FORBIDDEN'});
  assert.throws(()=>report(db,{respondent:'Synthetic Name'}),{code:'VALIDATION_ERROR'});
  assert.throws(()=>report(db,{unexpected:'field'}),{code:'VALIDATION_ERROR'});
  assert.throws(()=>report(db,{note:'password: '+'SYNTHETIC'+'VALUE'}),{code:'SYNTHETIC_DATA_REQUIRED'});
  assert.throws(()=>handover(db,{to_holder:'station:NOT-SIMULATED'}),{code:'VALIDATION_ERROR'});
  assert.throws(()=>report(db,{battery_id:'BAT-UNKNOWN'}),{code:'BATTERY_NOT_FOUND'});
  assert.equal(audit(db),head);
  assert.throws(()=>withTransaction(db,()=>{allocation(db);throw new Error('synthetic rollback');}),/synthetic rollback/);
  assert.equal(audit(db),head);
  assert.deepEqual(stock(db,'BAT-101'),old);assert.deepEqual(bay(db,currentBay.id),currentBay);
  assertGood(db);
});

test('hash-valid forged custody event or stock mismatch fails semantic replay and blocks further mutations',t=>{
  const db=fixture(t);allocation(db);
  db.prepare("UPDATE batteries SET status='READY' WHERE id='BAT-101'").run();
  assert.equal(verifyAuditChain(db).valid,true);
  assert.throws(()=>getCustody(db),{code:'AUDIT_CHAIN_INVALID'});
  const head=audit(db);
  assert.throws(()=>report(db,{battery_id:'BAT-103'}),{code:'AUDIT_CHAIN_INVALID'});
  assert.equal(audit(db),head);
  db.prepare("UPDATE batteries SET status='ISSUED' WHERE id='BAT-101'").run();
  assertGood(db);
  appendAuditEvent(db,{eventType:'BATTERY_HANDOVER',actorRole:'partner',actorName:'demo-partner',payload:{version:1,battery_id:'BAT-101',note:'Synthetic invalid shape'}});
  assert.equal(verifyAuditChain(db).valid,true);assert.equal(verifyAuditHistory(db).valid,true);
  assert.throws(()=>batteryLedger(db),{code:'AUDIT_CHAIN_INVALID'});
});

test('battery ledger event cap fails closed rather than returning a partial projection',t=>{
  const db=fixture(t);
  const insert=db.prepare('INSERT INTO audit_events (seq,event_id,incident_id,event_type,from_state,to_state,actor_role,actor_name,payload_json,prev_hash,event_hash,created_at) VALUES (?,?,NULL,?,NULL,NULL,?,?,?,?,?,?)');
  withTransaction(db,()=>{let {seq,event_hash:prevHash}=db.prepare('SELECT seq,event_hash FROM audit_events ORDER BY seq DESC LIMIT 1').get();
    const eventType='BATTERY_HANDOVER',actorRole='partner',actorName='demo-partner',payloadJson='{}',createdAt=new Date().toISOString();
    for(let i=0;i<2001;i++){const eventId=`evt_limit_${i}`;const eventHash=computeAuditHash({prevHash,eventId,incidentId:null,eventType,fromState:null,toState:null,actorRole,actorName,payloadJson,createdAt});insert.run(++seq,eventId,eventType,actorRole,actorName,payloadJson,prevHash,eventHash,createdAt);prevHash=eventHash;}
  });
  assert.equal(verifyAuditChain(db).valid,true);
  assert.throws(()=>batteryLedger(db),{code:'LEDGER_LIMIT'});
});


test('recorded holder is the only eligible respondent and driver projections redact other holder and actor identifiers',t=>{
  const db=fixture(t);allocation(db);simulateTelemetry(db,{station_id:'STN-NCR-01',bay_id:'B3',preset:'HEALTHY'});allocation(db,'BAT-103','driver-two');
  const before=audit(db);
  assert.throws(()=>report(db,{respondent:'driver-two'}),{code:'CUSTODY_CONFLICT'});
  assert.throws(()=>handover(db,{from_holder:'driver:driver-two',respondent:'driver-two'}),{code:'CUSTODY_CONFLICT'});
  assert.equal(audit(db),before);assert.equal(stock(db,'BAT-101').status,'ISSUED');
  const dispute=handover(db,{from_holder:'driver:driver-two'});
  assert.equal(dispute.case.respondent,'driver-one');assert.equal(dispute.case.reported_from,'driver:driver-two');
  evidence(db,dispute.case_id);
  const mine=getCustody(db,{role:'driver',username:'driver-one'});
  assert.equal(mine.batteries.length,1);assert.equal(mine.cases.length,1);assert.equal(mine.history.length,1);
  assert.equal(mine.history[0].actor_name,'restricted');assert.equal(mine.cases[0].reported_from,'driver:restricted');
  assert.equal(mine.cases[0].opened_by,'restricted');assert.equal(mine.cases[0].evidence[0].actor_name,'restricted');
  assert.equal(JSON.stringify(mine).includes('driver-two'),false);
  assert.equal(JSON.stringify(mine).includes('demo-partner'),false);
  const reply=response(db,dispute.case_id).case;
  assert.equal(reply.response.actor_name,'driver-one');assert.equal(reply.reported_from,'driver:restricted');
  assert.equal(reply.opened_by,'restricted');
  const other=getCustody(db,{role:'driver',username:'driver-two'});
  assert.equal(other.cases.length,0);assert.equal(other.batteries.length,1);assert.equal(other.history.length,1);
  assert.equal(other.history[0].battery_id,'BAT-103');
  assert.equal(getCustody(db).history.length,2);assert.equal(getCustody(db).cases[0].reported_from,'driver:driver-two');
  assertGood(db);
});

test('history returns last 100 movement records and explicit truncation without deleting audited moves',t=>{
  const db=fixture(t);
  const now=new Date().toISOString();
  let previous={holder:'station:STN-NCR-04',station_id:'STN-NCR-04',status:'READY',bay_code:null};
  for(let i=0;i<101;i++){
    const station_id=i%2===0?'STN-NCR-05':'STN-NCR-04',next={holder:`station:${station_id}`,station_id,status:'CHARGING',bay_code:null};
    appendAuditEvent(db,{eventType:'BATTERY_HANDOVER',actorRole:'partner',actorName:'demo-partner',payload:{version:1,battery_id:'BAT-901',previous,next,note:'Synthetic transfer history'},createdAt:now});previous=next;
  }
  db.prepare('UPDATE batteries SET station_id=?,status=? WHERE id=?').run(previous.station_id,previous.status,'BAT-901');
  const result=getCustody(db);
  assert.equal(result.history.length,100);assert.equal(result.history_truncated,true);
  assert.equal(result.history[0].to_holder,previous.holder);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_events WHERE event_type='BATTERY_HANDOVER'").get().n,101);
  const driverView=getCustody(db,{role:'driver',username:'driver-one'});
  assert.deepEqual(driverView.history,[]);assert.equal(driverView.history_truncated,false);
  assertGood(db);
});


test('selected contradictory foreign-station pointer refuses mutation without clearing any bay reference',t=>{
  const db=fixture(t);db.prepare("UPDATE bays SET current_battery_id='BAT-101' WHERE id='STN-NCR-04:B1'").run();
  const before=audit(db),old=stock(db,'BAT-101'),original=bay(db,'STN-NCR-01:B1'),foreign=bay(db,'STN-NCR-04:B1');
  assert.throws(()=>allocation(db),{code:'CUSTODY_CONFLICT'});
  assert.throws(()=>report(db),{code:'CUSTODY_CONFLICT'});
  assert.throws(()=>handover(db,{from_holder:'station:STN-NCR-01',to_holder:'repair:repair-one'}),{code:'CUSTODY_CONFLICT'});
  assert.equal(audit(db),before);assert.deepEqual(stock(db,'BAT-101'),old);assert.deepEqual(bay(db,original.id),original);assert.deepEqual(bay(db,foreign.id),foreign);
});


test('an Operations respondent cannot close their own case; another Operations reviewer can close after the reply',t=>{
  const db=fixture(t);
  const dispute=report(db,{respondent:'demo-ops'});
  evidence(db,dispute.case_id);
  respondBatteryCase(db,{...ops,case_id:dispute.case_id,note:'Synthetic respondent statement'});
  const before=audit(db);
  assert.throws(()=>resolve(db,dispute.case_id),{code:'AUTH_FORBIDDEN'});
  assert.equal(audit(db),before);
  const result=resolve(db,dispute.case_id,{actor_name:'other-ops'});
  assert.equal(result.case.status,'CLOSED');assert.equal(result.case.closed_by,'other-ops');assertGood(db);
});


test('direct custody issuance revalidates the common trip-fit policy and cannot fabricate a range or issue blocked stock',t=>{
  const db=fixture(t),row=stock(db,'BAT-101'),before=audit(db);
  const body={...partner,battery_id:row.id,station_id:row.station_id,driver_id:'driver-one',decision:{estimated_range_km:999,required_trip_km:15,load:'light',soc_pct:row.soc_pct,soh_pct:row.soh_pct,cycle_count:row.cycle_count,reason:'Synthetic forged estimate'}};
  assert.throws(()=>withTransaction(db,()=>allocateCustody(db,body)),{code:'VALIDATION_ERROR'});assert.equal(audit(db),before);
  const blocked=stock(db,'BAT-103');
  const candidate={...body,battery_id:blocked.id,decision:{...body.decision,estimated_range_km:estimateSyntheticRangeKm(blocked,'light'),soc_pct:blocked.soc_pct,soh_pct:blocked.soh_pct,cycle_count:blocked.cycle_count}};
  assert.throws(()=>withTransaction(db,()=>allocateCustody(db,candidate)),{code:'CUSTODY_CONFLICT'});assert.equal(audit(db),before);assert.equal(stock(db,'BAT-101').status,'READY');assertGood(db);
});

test('hash-valid recorded allocation with an impossible range is rejected by custody replay',t=>{
  const db=fixture(t),row=stock(db,'BAT-101');
  withTransaction(db,()=>{
    db.prepare('UPDATE bays SET current_battery_id=NULL WHERE station_id=? AND bay_code=? AND current_battery_id=?').run(row.station_id,row.bay_code,row.id);
    db.prepare("UPDATE batteries SET status='ISSUED',bay_code=NULL WHERE id=?").run(row.id);
    appendAuditEvent(db,{eventType:'BATTERY_ALLOCATED',actorRole:ops.actor_role,actorName:ops.actor_name,payload:{version:1,battery_id:row.id,driver_id:'driver-one',previous:{holder:`station:${row.station_id}`,station_id:row.station_id,status:'READY',bay_code:row.bay_code},next:{holder:'driver:driver-one',station_id:row.station_id,status:'ISSUED',bay_code:null},decision:{estimated_range_km:999,required_trip_km:200,load:'heavy',soc_pct:row.soc_pct,soh_pct:row.soh_pct,cycle_count:row.cycle_count,reason:'Synthetic impossible estimate'}}});
  });
  assert.equal(verifyAuditChain(db).valid,true);assert.equal(verifyAuditHistory(db).valid,true);
  assert.throws(()=>batteryLedger(db),{code:'AUDIT_CHAIN_INVALID'});
});
