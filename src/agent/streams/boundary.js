import { evaluateScopedSafety, detectHazards } from '../../domain/safety-gate.js';
import { safeJsonParse, verifyAuditChain, verifyAuditHistory } from '../../db/database.js';
import { INCIDENT_STATES } from '../../shared/state-machine.js';

export const text = (maxLength=1000) => ({type:'string',maxLength,minLength:1});
export const nullableText = (maxLength=1000) => ({...text(maxLength),nullable:true});
export const count = {type:'integer',minimum:0};
export const bool = {type:'boolean'};
export const state = {type:'string',enum:INCIDENT_STATES};
export const priority = {type:'string',enum:['P1_SAFETY','P2_URGENT','P3_STANDARD']};
export const strings = (maxItems,maxLength) => ({type:'array',maxItems,items:text(maxLength)});
export const strict = properties => ({type:'object',additionalProperties:false,required:Object.keys(properties),properties});

export function streamError(code,message,statusCode=409) {
  return Object.assign(new Error(message),{code,statusCode});
}

function canonicalUtc(value) {
  return typeof value==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString()===value;
}

export function assertCurrentIncident(db,incident,states) {
  const current=db.prepare('SELECT * FROM incidents WHERE id=?').get(incident?.id ?? '');
  if (!current || JSON.stringify(current)!==JSON.stringify(incident)) throw streamError('STALE_STREAM','Incident revision changed; retry the simulated operation.');
  if(db.prepare('SELECT is_simulated FROM stations WHERE id=?').get(current.station_id)?.is_simulated!==1) throw streamError('SIMULATION_SCOPE_DENIED','Only simulated stations are supported.');
  if (!verifyAuditChain(db).valid || !verifyAuditHistory(db).valid) throw streamError('AUDIT_CHAIN_INVALID','Audit integrity or semantic history check failed.');
  if (current.state==='CLOSED') throw streamError('TERMINAL_STATE','Incident is terminal.');
  if (states && !states.includes(current.state)) throw streamError('STREAM_STATE_DENIED','Incident state does not permit this stream.');
  return current;
}

export function scopedStreamSafety(db,incident,additionalText='') {
  const symptoms=safeJsonParse(incident.symptoms_json,[]);
  const partnerRows=db.prepare("SELECT summary,payload_json FROM evidence WHERE incident_id=? AND type='PARTNER_INFO' ORDER BY rowid DESC LIMIT 5").all(incident.id);
  const combined=[incident.title,incident.description,additionalText,...partnerRows.map(row=>row.summary+' '+row.payload_json)].join(' ');
  const scoped=evaluateScopedSafety(db,incident,{text:combined});
  const flags=new Map([...detectHazards({text:combined,symptoms}).flags,...scoped.flags].map(flag=>[flag.code,flag]));
  const affected=safeJsonParse(incident.affected_bay_ids_json,[]);
  const persistedLockedBay=db.prepare("SELECT bay_code FROM bays WHERE station_id=? AND status='LOCKED_SAFETY'").all(incident.station_id).some(b=>Array.isArray(affected)&&affected.includes(b.bay_code));
  if(persistedLockedBay) flags.set('SCOPED_BAY_SAFETY_LOCK',{code:'SCOPED_BAY_SAFETY_LOCK',severity:'CRITICAL',message:'A scoped simulated bay already has a safety lock; human review is required.'});
  if (incident.safety_locked) {
    for(const flag of safeJsonParse(incident.safety_flags_json,[])) if (typeof flag?.code==='string') flags.set(flag.code,flag);
  }
  return {
    ...scoped,
    fresh:db.prepare('SELECT is_simulated FROM stations WHERE id=?').get(incident.station_id)?.is_simulated===1 && scoped.fresh && scoped.samples.every(sample=>sample?.is_simulated===1 && canonicalUtc(sample.observed_at)),
    hasHazard:flags.size>0||Boolean(incident.safety_locked),
    safetyLock:Boolean(incident.safety_locked)||[...flags.values()].some(flag=>flag.severity==='CRITICAL'),
    flags:[...flags.values()],
  };
}

export function triageBasis(db,incident) {
  const scoped=scopedStreamSafety(db,incident);
  const evidenceVersion=db.prepare('SELECT COUNT(*) AS count,MAX(rowid) AS latest FROM evidence WHERE incident_id=?').get(incident.id);
  const evidence=db.prepare('SELECT rowid,id,type,payload_json,summary FROM evidence WHERE incident_id=? ORDER BY rowid DESC LIMIT 5').all(incident.id);
  const bays=db.prepare('SELECT id,bay_code,status,status_reason,updated_at FROM bays WHERE station_id=? ORDER BY bay_code').all(incident.station_id)
    .filter(bay=>safeJsonParse(incident.affected_bay_ids_json,[]).includes(bay.bay_code));
  return JSON.stringify({samples:scoped.samples,fresh:scoped.fresh,flags:scoped.flags,evidenceVersion,evidence,bays});
}
