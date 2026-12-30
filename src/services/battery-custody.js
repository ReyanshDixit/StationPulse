import { appendAuditEvent, generateId, hasTrustedTransactionAudit, isTransactionActive, verifyAuditChain, verifyAuditHistory, withTransaction } from '../db/database.js';
import { containsCredentialText } from '../agent/tools.js';
import { estimateSyntheticRangeKm, suitableCandidates } from './battery-allocation-policy.js';

const EVENT_TYPES=Object.freeze(['BATTERY_ALLOCATED','BATTERY_HANDOVER','BATTERY_CASE_OPENED','BATTERY_CASE_EVIDENCE_ADDED','BATTERY_CASE_RESPONDED','BATTERY_CASE_CLOSED']);
const MAX_EVENTS=2000;
const MAX_BATTERIES=512;
const MAX_EVIDENCE=20;
const STAFF=Object.freeze(['ops','partner','technician']);
const ROLES=Object.freeze([...STAFF,'driver']);
const STATUSES=Object.freeze(['READY','CHARGING','FAULTY','QUARANTINE','ISSUED']);
const INITIAL_STATUSES=STATUSES.filter(status=>status!=='ISSUED');
const CASE_KINDS=Object.freeze(['MISSING','DAMAGED','MISMATCH']);
const RESOLUTIONS=Object.freeze(['FOUND','DAMAGED_CONFIRMED','MISMATCH_CORRECTED','UNRESOLVED']);
const SLUG=/^[a-z][a-z0-9._-]{1,63}$/;
const ID=/^[A-Za-z0-9._:-]{1,64}$/;
const BATTERY_ID=/^[A-Za-z0-9._-]{1,64}$/;
const BAY=/^[A-Za-z0-9._-]{1,32}$/;
const CASE_ID=/^case_[a-f0-9]{12}$/;
const TEXT_CONTROL=/[\u0000-\u001f\u007f]/u;
const error=(statusCode,code)=>Object.assign(new Error(code),{statusCode,code});
const bad=()=>{throw error(400,'VALIDATION_ERROR');};
const conflict=()=>{throw error(409,'CUSTODY_CONFLICT');};
const invalid=()=>{throw error(409,'AUDIT_CHAIN_INVALID');};
const limit=()=>{throw error(409,'LEDGER_LIMIT');};
const forbid=()=>{throw error(403,'AUTH_FORBIDDEN');};
const requireLedger=condition=>{if(!condition)invalid();};
const exact=(value,keys)=>Boolean(value&&typeof value==='object'&&!Array.isArray(value)&&[Object.prototype,null].includes(Object.getPrototypeOf(value))&&Reflect.ownKeys(value).length===keys.length&&keys.every(key=>{const d=Object.getOwnPropertyDescriptor(value,key);return d?.enumerable===true&&Object.hasOwn(d,'value');}));
const slug=value=>typeof value==='string'&&SLUG.test(value);
const batteryId=value=>typeof value==='string'&&BATTERY_ID.test(value);
const caseId=value=>typeof value==='string'&&CASE_ID.test(value);
const note=value=>typeof value==='string'&&value.trim().length>=3&&Buffer.byteLength(value,'utf8')<=500&&!TEXT_CONTROL.test(value);
const date=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(Date.parse(value)).toISOString()===value;
const actor=(role,name)=>ROLES.includes(role)&&slug(name);
const staff=(role,name)=>STAFF.includes(role)&&slug(name);
const holderKind=holder=>holder?.split(':')[0];
const holderName=holder=>holder?.slice(holder.indexOf(':')+1);
const validHolder=(holder,stations)=>typeof holder==='string'&&holder.length<=72&&((holder.startsWith('station:')&&stations.has(holderName(holder)))||(['driver','repair'].includes(holderKind(holder))&&slug(holderName(holder))));
const stateFields=['holder','station_id','status','bay_code'];
const stateOf=record=>({holder:record.holder,station_id:record.station_id,status:record.status,bay_code:record.bay_code});
const stateSame=(left,right)=>stateFields.every(key=>left[key]===right[key]);
const boundedDecision=decision=>{
  if(!exact(decision,['estimated_range_km','required_trip_km','load','soc_pct','soh_pct','cycle_count','reason']))return false;
  return Number.isFinite(decision.estimated_range_km)&&decision.estimated_range_km>=decision.required_trip_km&&Number.isFinite(decision.required_trip_km)&&decision.required_trip_km>0&&decision.required_trip_km<=200&&
    ['light','standard','heavy'].includes(decision.load)&&Number.isFinite(decision.soc_pct)&&decision.soc_pct>=0&&decision.soc_pct<=100&&Number.isFinite(decision.soh_pct)&&decision.soh_pct>=0&&decision.soh_pct<=100&&Number.isSafeInteger(decision.cycle_count)&&decision.cycle_count>=0&&note(decision.reason)&&estimateSyntheticRangeKm({chemistry:'LFP-48V',temp_c:0,soc_pct:decision.soc_pct,soh_pct:decision.soh_pct,cycle_count:decision.cycle_count},decision.load)===decision.estimated_range_km;
};

function validatedBody(body,keys,roles=STAFF){
  if(!exact(body,[...keys,'actor_role','actor_name']))bad();
  if(containsCredentialText(body))throw error(400,'SYNTHETIC_DATA_REQUIRED');
  if(!actor(body.actor_role,body.actor_name))bad();
  if(!roles.includes(body.actor_role))forbid();
  return body;
}

function validateState(state,stations,stationBays){
  return exact(state,stateFields)&&stations.has(state.station_id)&&validHolder(state.holder,stations)&&STATUSES.includes(state.status)&&
    (state.bay_code===null||(typeof state.bay_code==='string'&&BAY.test(state.bay_code)&&stationBays.has(`${state.station_id}:${state.bay_code}`)))&&
    (holderKind(state.holder)!=='station'||holderName(state.holder)===state.station_id)&&
    (holderKind(state.holder)==='station'||state.bay_code===null)&&
    (state.status!=='ISSUED'||holderKind(state.holder)==='driver')&&
    (holderKind(state.holder)!=='driver'||['ISSUED','QUARANTINE'].includes(state.status))&&
    (holderKind(state.holder)!=='repair'||state.status==='QUARANTINE');
}

const movementState=(previous,to)=>({holder:to,station_id:holderKind(to)==='station'?holderName(to):previous.station_id,status:holderKind(to)==='repair'||['QUARANTINE','FAULTY'].includes(previous.status)?'QUARANTINE':'CHARGING',bay_code:null});
const ownState=(current,state)=>Object.assign(current,state,{anchored:true});
const evidenceRecord=(event,payload)=>({note:payload.note,actor_name:event.actor_name,actor_role:event.actor_role,at:event.created_at});
const validRespondent=(holder,respondent)=>slug(respondent)&&(holderKind(holder)==='station'||holderName(holder)===respondent);
const movementRecord=(event,p)=>({event_id:event.event_id,battery_id:p.battery_id,from_holder:p.previous.holder,to_holder:p.next.holder,actor_role:event.actor_role,actor_name:event.actor_name,at:event.created_at});

export function batteryLedger(db){
  if(!verifyAuditChain(db).valid||!verifyAuditHistory(db).valid)invalid();
  const stations=new Set(db.prepare('SELECT id FROM stations WHERE is_simulated=1').all().map(row=>row.id));
  const stationBays=new Set(db.prepare('SELECT b.station_id,b.bay_code FROM bays b JOIN stations s ON b.station_id=s.id WHERE s.is_simulated=1 LIMIT 2001').all().map(row=>`${row.station_id}:${row.bay_code}`));
  if(stationBays.size>2000)limit();
  const rows=db.prepare('SELECT b.id,b.station_id,b.status,b.bay_code FROM batteries b JOIN stations s ON b.station_id=s.id WHERE s.is_simulated=1 ORDER BY b.id LIMIT ?').all(MAX_BATTERIES+1);
  if(rows.length>MAX_BATTERIES)limit();
  const actual=new Map(rows.map(row=>[row.id,row]));
  const batteries=new Map(rows.map(row=>[row.id,{battery_id:row.id,holder:`station:${row.station_id}`,station_id:row.station_id,status:row.status,bay_code:row.bay_code,open_case_id:null,anchored:false}]));
  const cases=new Map();
  const driverPacks=new Map();
  const history=[];
  const events=db.prepare("SELECT * FROM audit_events WHERE event_type GLOB 'BATTERY_*' ORDER BY seq LIMIT ?").all(MAX_EVENTS+1);
  if(events.length>MAX_EVENTS)limit();
  for(const event of events){
    requireLedger(EVENT_TYPES.includes(event.event_type)&&event.incident_id===null&&event.from_state===null&&event.to_state===null&&actor(event.actor_role,event.actor_name)&&date(event.created_at)&&Buffer.byteLength(event.payload_json,'utf8')<=4096);
    let p;try{p=JSON.parse(event.payload_json);}catch{invalid();}
    requireLedger(p&&p.version===1&&batteryId(p.battery_id)&&batteries.has(p.battery_id)&&!containsCredentialText(p));
    const item=batteries.get(p.battery_id);
    function before(fields){
      requireLedger(exact(p,fields)&&validateState(p.previous,stations,stationBays)&&validateState(p.next,stations,stationBays));
      if(!item.anchored){
        requireLedger(holderKind(p.previous.holder)==='station'&&INITIAL_STATUSES.includes(p.previous.status));
        ownState(item,p.previous);
      }
      requireLedger(stateSame(item,p.previous));
    }
    if(event.event_type==='BATTERY_ALLOCATED'){
      before(['version','battery_id','previous','next','driver_id','decision']);
      requireLedger(['ops','partner'].includes(event.actor_role)&&slug(p.driver_id)&&boundedDecision(p.decision)&&!driverPacks.has(p.driver_id)&&item.open_case_id===null&&holderKind(item.holder)==='station'&&item.status==='READY');
      const expected={holder:`driver:${p.driver_id}`,station_id:item.station_id,status:'ISSUED',bay_code:null};
      requireLedger(stateSame(p.next,expected));
      driverPacks.set(p.driver_id,p.battery_id);ownState(item,p.next);history.push(movementRecord(event,p));continue;
    }
    if(event.event_type==='BATTERY_HANDOVER'){
      before(['version','battery_id','previous','next','note']);
      requireLedger(staff(event.actor_role,event.actor_name)&&note(p.note)&&item.open_case_id===null&&p.next.holder!==item.holder&&holderKind(p.next.holder)!=='driver'&&stateSame(p.next,movementState(p.previous,p.next.holder)));
      if(holderKind(item.holder)==='driver'){requireLedger(driverPacks.get(holderName(item.holder))===p.battery_id);driverPacks.delete(holderName(item.holder));}
      ownState(item,p.next);history.push(movementRecord(event,p));continue;
    }
    if(event.event_type==='BATTERY_CASE_OPENED'){
      before(['version','battery_id','case_id','kind','respondent','note','previous','next','reported_from','reported_to','condition']);
      requireLedger(staff(event.actor_role,event.actor_name)&&caseId(p.case_id)&&!cases.has(p.case_id)&&CASE_KINDS.includes(p.kind)&&validRespondent(item.holder,p.respondent)&&note(p.note)&&item.open_case_id===null&&stateSame(p.next,{...p.previous,status:'QUARANTINE'}));
      const direct=p.reported_from===null&&p.reported_to===null&&p.condition===null;
      const attempted=validHolder(p.reported_from,stations)&&validHolder(p.reported_to,stations)&&['OK','DAMAGED','MISSING'].includes(p.condition)&&p.kind===(p.reported_from!==item.holder?'MISMATCH':p.condition);
      requireLedger(direct||attempted);
      ownState(item,p.next);item.open_case_id=p.case_id;
      cases.set(p.case_id,{case_id:p.case_id,battery_id:p.battery_id,kind:p.kind,respondent:p.respondent,opened_by:event.actor_name,opened_role:event.actor_role,opened_at:event.created_at,note:p.note,reported_from:p.reported_from,reported_to:p.reported_to,condition:p.condition,status:'OPEN',evidence:[],response:null,resolution:null,closure_note:null,closed_at:null,closed_by:null});continue;
    }
    requireLedger(exact(p,event.event_type==='BATTERY_CASE_CLOSED'?['version','battery_id','case_id','note','resolution']:['version','battery_id','case_id','note'])&&caseId(p.case_id)&&note(p.note));
    const dispute=cases.get(p.case_id);
    requireLedger(item.anchored&&dispute&&dispute.battery_id===p.battery_id&&dispute.status!=='CLOSED'&&item.open_case_id===p.case_id);
    if(event.event_type==='BATTERY_CASE_EVIDENCE_ADDED'){
      requireLedger(staff(event.actor_role,event.actor_name)&&dispute.evidence.length<MAX_EVIDENCE);
      dispute.evidence.push(evidenceRecord(event,p));
      // A response must cover the current evidence, not an earlier package.
      dispute.response=null;dispute.status='OPEN';
    }else if(event.event_type==='BATTERY_CASE_RESPONDED'){
      requireLedger(event.actor_name===dispute.respondent&&dispute.evidence.length>0&&dispute.response===null);
      dispute.response=evidenceRecord(event,p);dispute.status='RESPONDED';
    }else{
      requireLedger(event.actor_role==='ops'&&event.actor_name!==dispute.respondent&&dispute.evidence.length>0&&dispute.response!==null&&RESOLUTIONS.includes(p.resolution));
      dispute.resolution=p.resolution;dispute.closure_note=p.note;dispute.closed_at=event.created_at;dispute.closed_by=event.actor_name;dispute.status='CLOSED';item.open_case_id=null;
    }
  }
  const matching=db.prepare('SELECT station_id,bay_code FROM bays WHERE current_battery_id=?');
  for(const [id,item] of batteries){
    const row=actual.get(id);
    requireLedger(stations.has(row.station_id)&&batteryId(id));
    if(!item.anchored){requireLedger(INITIAL_STATUSES.includes(row.status));continue;}
    requireLedger(row.station_id===item.station_id&&row.status===item.status&&row.bay_code===item.bay_code&&validateState(stateOf(item),stations,stationBays));
    const refs=matching.all(id);
    if(item.bay_code===null)requireLedger(refs.length===0);
    else requireLedger(refs.length===1&&refs[0].station_id===item.station_id&&refs[0].bay_code===item.bay_code);
  }
  return {batteries,cases,stations,history,event_count:events.length};
}

function findBattery(ledger,id){if(!batteryId(id))bad();const item=ledger.batteries.get(id);if(!item)throw error(404,'BATTERY_NOT_FOUND');return item;}
function findCase(ledger,id){if(!caseId(id))bad();const result=ledger.cases.get(id);if(!result)throw error(404,'CASE_NOT_FOUND');if(result.status==='CLOSED')conflict();return result;}
function mutate(db,operation){return withTransaction(db,()=>{if(!hasTrustedTransactionAudit(db))invalid();const ledger=batteryLedger(db);if(ledger.event_count>=MAX_EVENTS)limit();const result=operation(ledger);batteryLedger(db);return result;});}
function event(db,eventType,body,payload){return appendAuditEvent(db,{eventType,actorRole:body.actor_role,actorName:body.actor_name,payload:{version:1,...payload}});}
function updateStock(db,item,next,moved){
  const refs=db.prepare('SELECT station_id,bay_code FROM bays WHERE current_battery_id=? LIMIT 2').all(item.battery_id);
  if(item.bay_code===null?refs.length!==0:refs.length!==1||refs[0].station_id!==item.station_id||refs[0].bay_code!==item.bay_code)conflict();
  if(moved&&item.bay_code!==null){const cleared=db.prepare('UPDATE bays SET current_battery_id=NULL WHERE station_id=? AND bay_code=? AND current_battery_id=?').run(item.station_id,item.bay_code,item.battery_id);if(cleared.changes!==1)conflict();}
  const result=db.prepare('UPDATE batteries SET station_id=?,bay_code=?,status=?,updated_at=? WHERE id=? AND station_id=? AND status=? AND bay_code IS ?').run(next.station_id,next.bay_code,next.status,new Date().toISOString(),item.battery_id,item.station_id,item.status,item.bay_code);
  if(result.changes!==1)conflict();
}
function visibleBattery(item){return {battery_id:item.battery_id,station_id:item.station_id,holder:item.holder,status:item.status,open_case_id:item.open_case_id};}
const driverHolder=(holder,username)=>holder===null||holderKind(holder)==='station'||holder===`driver:${username}`?holder:`${holderKind(holder)}:restricted`;
const driverActor=(actorName,username)=>actorName===null||actorName===username?actorName:'restricted';
function projectDriverCase(dispute,username){
  if(dispute.respondent!==username)forbid();
  const projectRecord=record=>record?{...record,actor_name:driverActor(record.actor_name,username)}:null;
  return {...dispute,opened_by:driverActor(dispute.opened_by,username),closed_by:driverActor(dispute.closed_by,username),reported_from:driverHolder(dispute.reported_from,username),reported_to:driverHolder(dispute.reported_to,username),evidence:dispute.evidence.map(projectRecord),response:projectRecord(dispute.response)};
}

export function allocateCustody(db,body,{nowMs=Date.now()}={}){
  validatedBody(body,['battery_id','station_id','driver_id','decision'],['ops','partner']);
  if(!isTransactionActive(db)||!hasTrustedTransactionAudit(db))conflict();
  if(typeof body.station_id!=='string'||!ID.test(body.station_id)||!slug(body.driver_id)||!boundedDecision(body.decision))bad();
  return mutate(db,ledger=>{
    const item=findBattery(ledger,body.battery_id);
    if(item.open_case_id!==null||item.holder!==`station:${body.station_id}`||item.status!=='READY'||[...ledger.batteries.values()].some(b=>b.holder===`driver:${body.driver_id}`))conflict();
    const row=db.prepare('SELECT soc_pct,soh_pct,cycle_count FROM batteries WHERE id=?').get(body.battery_id);
    if(row.soc_pct!==body.decision.soc_pct||row.soh_pct!==body.decision.soh_pct||row.cycle_count!==body.decision.cycle_count)conflict();
    const station=db.prepare('SELECT * FROM stations WHERE id=? AND is_simulated=1').get(body.station_id);
    if(!station||!Number.isSafeInteger(nowMs)||!Number.isFinite(new Date(nowMs).getTime()))conflict();
    const candidate=suitableCandidates(db,station,ledger,{trip_km:body.decision.required_trip_km,load:body.decision.load},nowMs)[0];
    if(candidate?.battery.id!==body.battery_id||candidate.estimated_range_km!==body.decision.estimated_range_km)conflict();
    const previous=stateOf(item),next={holder:`driver:${body.driver_id}`,station_id:item.station_id,status:'ISSUED',bay_code:null};
    updateStock(db,item,next,true);
    const record=event(db,'BATTERY_ALLOCATED',body,{battery_id:item.battery_id,driver_id:body.driver_id,previous,next,decision:body.decision});
    return {battery_id:item.battery_id,holder:next.holder,custody_event_id:record.event_id};
  });
}

function openCase(db,ledger,item,body,kind,reported_from=null,reported_to=null,condition=null){
  if(item.open_case_id!==null||!validRespondent(item.holder,body.respondent))conflict();
  const previous=stateOf(item),next={...previous,status:'QUARANTINE'};
  const id=generateId('case');
  updateStock(db,item,next,false);
  event(db,'BATTERY_CASE_OPENED',body,{battery_id:item.battery_id,case_id:id,kind,respondent:body.respondent,note:body.note,previous,next,reported_from,reported_to,condition});
  return {outcome:'CASE_OPENED',case_id:id,case:batteryLedger(db).cases.get(id)};
}

export function recordHandover(db,body){
  validatedBody(body,['battery_id','from_holder','to_holder','condition','respondent','note']);
  if(!slug(body.respondent)||!note(body.note)||!['OK','DAMAGED','MISSING'].includes(body.condition))bad();
  return mutate(db,ledger=>{
    const item=findBattery(ledger,body.battery_id);
    if(!validHolder(body.from_holder,ledger.stations)||!validHolder(body.to_holder,ledger.stations)||body.from_holder===body.to_holder)bad();
    if(item.open_case_id!==null)conflict();
    if(body.from_holder!==item.holder||body.condition!=='OK')return openCase(db,ledger,item,body,body.from_holder!==item.holder?'MISMATCH':body.condition,body.from_holder,body.to_holder,body.condition);
    if(holderKind(body.to_holder)==='driver')conflict();
    const previous=stateOf(item),next=movementState(previous,body.to_holder);
    updateStock(db,item,next,true);
    const record=event(db,'BATTERY_HANDOVER',body,{battery_id:item.battery_id,previous,next,note:body.note});
    return {outcome:'RECORDED',battery_id:item.battery_id,holder:next.holder,status:next.status,custody_event_id:record.event_id};
  });
}
export function openBatteryCase(db,body){
  validatedBody(body,['battery_id','kind','respondent','note']);
  if(!CASE_KINDS.includes(body.kind)||!slug(body.respondent)||!note(body.note))bad();
  return mutate(db,ledger=>openCase(db,ledger,findBattery(ledger,body.battery_id),body,body.kind));
}
export function addCaseEvidence(db,body){
  validatedBody(body,['case_id','note']);if(!note(body.note))bad();
  return mutate(db,ledger=>{const dispute=findCase(ledger,body.case_id);if(dispute.evidence.length>=MAX_EVIDENCE)limit();event(db,'BATTERY_CASE_EVIDENCE_ADDED',body,{battery_id:dispute.battery_id,case_id:dispute.case_id,note:body.note});return {outcome:'CASE_UPDATED',case_id:body.case_id,case:batteryLedger(db).cases.get(body.case_id)};});
}
export function respondBatteryCase(db,body){
  validatedBody(body,['case_id','note'],ROLES);if(!note(body.note))bad();
  return mutate(db,ledger=>{const dispute=findCase(ledger,body.case_id);if(body.actor_name!==dispute.respondent)forbid();if(!dispute.evidence.length||dispute.response!==null)throw error(409,'CASE_REQUIREMENTS');event(db,'BATTERY_CASE_RESPONDED',body,{battery_id:dispute.battery_id,case_id:dispute.case_id,note:body.note});const result=batteryLedger(db).cases.get(body.case_id);return {outcome:'CASE_UPDATED',case_id:body.case_id,case:body.actor_role==='driver'?projectDriverCase(result,body.actor_name):result};});
}
export function closeBatteryCase(db,body){
  validatedBody(body,['case_id','note','resolution'],['ops']);if(!note(body.note)||!RESOLUTIONS.includes(body.resolution))bad();
  return mutate(db,ledger=>{const dispute=findCase(ledger,body.case_id);if(body.actor_name===dispute.respondent)forbid();if(!dispute.evidence.length||!dispute.response)throw error(409,'CASE_REQUIREMENTS');event(db,'BATTERY_CASE_CLOSED',body,{battery_id:dispute.battery_id,case_id:dispute.case_id,note:body.note,resolution:body.resolution});return {outcome:'CLOSED',case_id:body.case_id,case:batteryLedger(db).cases.get(body.case_id)};});
}
export function getCustody(db,user=null){
  const ledger=batteryLedger(db);
  if(user!==null&&!actor(user.role,user.username))forbid();
  let cases=[...ledger.cases.values()],batteries=[...ledger.batteries.values()],history=ledger.history;
  if(user?.role==='driver'){
    cases=cases.filter(dispute=>dispute.respondent===user.username);
    const related=new Set(cases.map(dispute=>dispute.battery_id));
    const own=`driver:${user.username}`;
    batteries=batteries.filter(item=>item.holder===own||related.has(item.battery_id)).map(item=>({...item,holder:driverHolder(item.holder,user.username)}));
    history=history.filter(item=>item.from_holder===own||item.to_holder===own||related.has(item.battery_id)).map(item=>({...item,from_holder:driverHolder(item.from_holder,user.username),to_holder:driverHolder(item.to_holder,user.username),actor_name:driverActor(item.actor_name,user.username)}));
    cases=cases.map(dispute=>projectDriverCase(dispute,user.username));
  }
  return {batteries:batteries.map(visibleBattery),cases,history:history.slice(-100).reverse(),history_truncated:history.length>100};
}
