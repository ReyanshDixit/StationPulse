import test from 'node:test';
import assert from 'node:assert/strict';
import { initDatabase } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { getIncidentBundle,listIncidents,executeCheck,runVerification,confirmClosure,assignTechnician,startRepair,recordRepairEvidence } from '../src/services/incident-service.js';
import { listStations,getDriverAlternatives } from '../src/services/station-service.js';
import { deriveViewPolicy,scopedTelemetryFresh,splitAlternatives,routeGuard } from '../public/js/views/view-policy.js';
import { api } from '../public/js/api.js';
import { renderIncidentDetailView } from '../public/js/views/incident-detail.js';
import { renderPartnerView } from '../public/js/views/partner.js';
import { renderTechView } from '../public/js/views/tech.js';
import { renderDriverView } from '../public/js/views/driver.js';
import { CONFIG } from '../src/config.js';
CONFIG.DEMO_MODE = true;

function dbFor(t){const db=initDatabase(':memory:');seedDatabase(db);t.after(()=>db.close());return db;}
const partner={actor_role:'partner',actor_name:'Synthetic partner'};
const tech={actor_role:'technician',actor_name:'Synthetic assigned reviewer'};
const ops={assigned_by:'Synthetic Ops',assigned_by_role:'ops'};
const root=()=>({innerHTML:'',classList:{add(){},remove(){}},querySelector(){return null;},querySelectorAll(){return[];}});
const context=role=>({lastRole:role,isCurrent:()=>true,refreshAuditBadge(){},navigateRole(){},openIncident(){},selectedPartnerStationId:'STN-NCR-01',selectedDriverStationId:'STN-NCR-02'});

function verifyGuided(db) {
  executeCheck(db,'inc_seed_1001',{...partner,check_id:'CHK_LED_STATUS',outcome:'PASS'});
  executeCheck(db,'inc_seed_1001',{...partner,check_id:'CHK_RESEAT_CONNECTOR_OFF',outcome:'PASS'});
  return runVerification(db,'inc_seed_1001',{...partner,mode:'FORCE_PASS'}).verification_check;
}

function mockApi(t,db){
  t.mock.method(api,'getStations',async()=>listStations(db));
  t.mock.method(api,'getIncidents',async filters=>listIncidents(db,filters||{}));
  t.mock.method(api,'getIncident',async id=>getIncidentBundle(db,id));
  t.mock.method(api,'getAlternatives',async id=>getDriverAlternatives(db,id));
}

test('partner actions require recommended category, exact scoped fresh telemetry and server permission',t=>{
  const db=dbFor(t),bundle=getIncidentBundle(db,'inc_seed_1001');
  assert.equal(scopedTelemetryFresh(bundle),true);
  assert.equal(bundle.guided_check_gate.allowed,true);
  const allowed=deriveViewPolicy(bundle,'partner');
  assert.equal(allowed.canCheck,true);
  assert.ok(allowed.checkList.length>0);
  assert.ok(allowed.checkList.every(c=>c.recommended&&c.matches_category));
  assert.equal(deriveViewPolicy({...bundle,guided_check_gate:undefined},'partner').canCheck,false);
  assert.equal(deriveViewPolicy({...bundle,guided_check_gate:{...bundle.guided_check_gate,allowed:false,safety_lock_required:true}},'partner').canCheck,false);
  const wrong={...bundle,telemetry:bundle.telemetry.filter(row=>row.bay_code!=='B2')};
  assert.equal(deriveViewPolicy(wrong,'partner').canCheck,false);
  assert.equal(deriveViewPolicy(bundle,'ops').canCheck,false);
  assert.equal(deriveViewPolicy(bundle,'tech').canCheck,false);
  const corrupt={...bundle,guided_check_gate:{...bundle.guided_check_gate,audit_valid:false}};
  for(const role of ['ops','partner','tech','driver']){
    const p=deriveViewPolicy(corrupt,role);
    for(const permission of ['canInfo','canCheck','canAssign','canStartRepair','canRepair','canVerify','canEscalate','canReview','canApprove','canClose'])assert.equal(p[permission],false);
  }
});

test('locked draft cannot expose partner checks or technician assignment; human Ops owns assignment',t=>{
  const db=dbFor(t),bundle=getIncidentBundle(db,'inc_seed_1002');
  const p=deriveViewPolicy(bundle,'partner'),o=deriveViewPolicy(bundle,'ops'),x=deriveViewPolicy(bundle,'tech');
  assert.equal(p.canCheck,false);assert.equal(p.canInfo,true);assert.equal(p.canAssign,false);assert.equal(p.canRepair,false);
  assert.equal(o.canAssign,true);assert.equal(o.canClose,false);
  assert.equal(x.canAssign,false);assert.equal(x.canStartRepair,false);assert.equal(x.canVerify,false);
  assignTechnician(db,bundle.incident.id,{...ops,technician_name:tech.actor_name});
  const assigned=deriveViewPolicy(getIncidentBundle(db,bundle.incident.id),'tech');
  assert.equal(assigned.canStartRepair,true);
  assert.equal(assigned.handoff.assigned_tech_name,tech.actor_name);
  startRepair(db,bundle.incident.id,tech);
  const started=deriveViewPolicy(getIncidentBundle(db,bundle.incident.id),'tech');
  assert.equal(started.canRepair,true);assert.equal(started.canVerify,false);
  recordRepairEvidence(db,bundle.incident.id,{...tech,summary:'Synthetic completed repair',ready_for_verification:true});
  const completed=deriveViewPolicy(getIncidentBundle(db,bundle.incident.id),'tech');
  assert.equal(completed.canVerify,true);
  assert.equal(deriveViewPolicy(getIncidentBundle(db,bundle.incident.id),'partner').canVerify,false);
});

test('exact reviewed verification and explicit matching approval are necessary for Ops closure',t=>{
  const db=dbFor(t),check=verifyGuided(db);
  const bundle=getIncidentBundle(db,'inc_seed_1001');
  const review=deriveViewPolicy(bundle,'partner');
  assert.equal(review.canApprove,true);
  assert.equal(review.exactId,check.id);
  assert.equal(deriveViewPolicy(bundle,'ops').canClose,false);
  assert.equal(deriveViewPolicy({...bundle,verification_gate:{...bundle.verification_gate,latest_check:{id:'other'}}},'partner').canReview,false);
  confirmClosure(db,bundle.incident.id,{verification_check_id:check.id,confirmed_by:'Synthetic reviewer',role:'partner',decision:'APPROVE',attestation:true});
  const approved=getIncidentBundle(db,bundle.incident.id);
  assert.equal(deriveViewPolicy(approved,'ops').canClose,true);
  assert.equal(deriveViewPolicy(approved,'partner').canClose,false);
  assert.equal(deriveViewPolicy(approved,'driver').canReview,false);
  assert.equal(deriveViewPolicy(approved,'ops',Date.now()+16*60000).canClose,false);
  assert.equal(deriveViewPolicy({...approved,closure_gate:{...approved.closure_gate,latest_confirmation:{...approved.closure_gate.latest_confirmation,verification_check_id:'old-check'}}},'ops').canClose,false);
});

test('alternative recommendations use server-eligible fresh simulated rows only and exclude origin',t=>{
  const db=dbFor(t),data=getDriverAlternatives(db,'STN-NCR-02'),actual=splitAlternatives(data,'STN-NCR-02');
  assert.ok(actual.fresh.length>0);
  assert.ok(actual.fresh.every(item=>item.recommended===true&&item.telemetry_fresh===true&&item.available_bays_count>0&&item.ready_batteries_count>0));
  assert.ok([...actual.fresh,...actual.other].every(item=>item.station_id!=='STN-NCR-02'));
  const sample=actual.fresh[0];
  const candidates=[{...sample,station_id:'missing-fresh',telemetry_fresh:undefined},{...sample,station_id:'no-capacity',available_bays_count:0},{...sample,station_id:'not-recommended',recommended:false},{...sample,station_id:'not-simulated',is_simulated:false},{...sample,station_id:'STN-NCR-02'}];
  const result=splitAlternatives({fresh_alternatives:[...candidates,sample,sample]},'STN-NCR-02');
  assert.equal(result.fresh.length,1);
  assert.equal(result.other.length,4);
});

test('new station-wide simulated hazard disables guided controls before mutation',t=>{
  const db=dbFor(t),before=getIncidentBundle(db,'inc_seed_1001');
  assert.equal(deriveViewPolicy(before,'partner').canCheck,true);
  db.prepare(`INSERT INTO telemetry_snapshots(id,station_id,bay_code,mains_voltage_v,mains_frequency_hz,output_voltage_v,output_current_a,ambient_temp_c,pack_temp_c,error_code,network_status,observed_at,is_simulated)
    VALUES('view-new-hazard','STN-NCR-01',NULL,231,50,58,14,28,51,NULL,'CONNECTED',?,1)`).run(new Date().toISOString());
  const after=getIncidentBundle(db,'inc_seed_1001');
  assert.equal(deriveViewPolicy(after,'partner').canCheck,false);
  assert.equal(after.guided_check_gate.safety_lock_required,true);
});

test('actual view markup contains role-specific controls and never fake reservation or unchecked closure action',async t=>{
  const db=dbFor(t);mockApi(t,db);
  const partnerView=root(),partnerCtx=context('partner');
  await renderPartnerView(partnerView,partnerCtx);
  assert.match(partnerView.innerHTML,/data-check-form/);
  assert.doesNotMatch(partnerView.innerHTML,/data-repair-form|partner-repair-note|data-assign-form/);
  partnerCtx.selectedPartnerStationId='STN-NCR-02';
  await renderPartnerView(partnerView,partnerCtx);
  assert.match(partnerView.innerHTML,/Safety lock active/);
  assert.doesNotMatch(partnerView.innerHTML,/data-check-form|partner-run-verify/);
  const techView=root();
  await renderTechView(techView,context('tech'));
  assert.match(techView.innerHTML,/Awaiting human Ops/);
  assert.doesNotMatch(techView.innerHTML,/data-assign-form|Approve &amp; Assign Technician/);
  const driverView=root();
  await renderDriverView(driverView,context('driver'));
  assert.match(driverView.innerHTML,/No real route, reservation or pack allocation/);
  assert.doesNotMatch(driverView.innerHTML,/data-reserve-station|Reserve Swap Slot/);
  const detail=root();
  await renderIncidentDetailView(detail,'inc_seed_1001',context('ops'));
  assert.match(detail.innerHTML,/id="det-attempt-close-btn" disabled/);
  assert.doesNotMatch(detail.innerHTML,/Test Gate Rejection|id="det-repair-form"|id="det-check-form"/);
  const check=verifyGuided(db);
  await renderIncidentDetailView(detail,'inc_seed_1001',context('partner'));
  assert.match(detail.innerHTML,new RegExp(check.id));
  assert.match(detail.innerHTML,/name="attestation" \/>/);
  assert.match(detail.innerHTML,/value="APPROVE"[^>]*disabled/);
  assert.doesNotMatch(detail.innerHTML,/id="det-attempt-close-btn"/);
});

test('old route or selection never repaints from a delayed response and recorded text is escaped',async t=>{
  const db=dbFor(t);mockApi(t,db);
  db.prepare("UPDATE incidents SET title=? WHERE id='inc_seed_1001'").run('<img src=x onerror=alert(1)>');
  const detail=root(),ctx=context('ops');
  await renderIncidentDetailView(detail,'inc_seed_1001',ctx);
  assert.match(detail.innerHTML,/&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(detail.innerHTML,/<img src=x onerror=alert\(1\)>/);
  let active=true,release;
  api.getIncident.mock.mockImplementation(()=>new Promise(resolve=>release=resolve));
  const pending=renderIncidentDetailView(detail,'inc_seed_1001',{...ctx,isCurrent:()=>active});
  active=false;
  detail.innerHTML='NEW ROUTE';
  release(getIncidentBundle(db,'inc_seed_1001'));
  await pending;
  assert.equal(detail.innerHTML,'NEW ROUTE');
  const guard=routeGuard({isCurrent:()=>true});
  const old=guard.next(),current=guard.next();
  assert.equal(guard.current(old),false);assert.equal(guard.current(current),true);
});
