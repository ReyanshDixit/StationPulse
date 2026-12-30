import { createHttpError } from '../services/station-service.js';

const deny=()=>{throw createHttpError(403,'AUTH_FORBIDDEN');};
const DRIVER_READS=new Set(['/api/stations','/api/catalog','/api/ready','/api/health','/api/audit/verify','/api/batteries/custody']);
const PARTNER_ACTIONS=new Set(['info','checks','escalate','verify','confirm']);
const TECH_ACTIONS=new Set(['info','checks','escalate','start-repair','repair-evidence','verify','confirm']);

export function authorizeRead(user,pathname){
  if(user.role!=='driver')return;
  if(!DRIVER_READS.has(pathname)&&!/^\/api\/stations\/[^/]+\/alternatives$/.test(pathname))deny();
}

export function driverStations(stations){
  return stations.map(station=>({id:station.id,name:station.name,area:station.area,status:station.status,is_simulated:station.is_simulated,telemetry_fresh:station.telemetry_fresh,telemetry_age_minutes:station.telemetry_age_minutes,bays:station.bays.map(b=>({bay_code:b.bay_code,status:b.status}))}));
}

export function driverAlternatives(value){
  return {...value,affected_bays:value.affected_bays?.map(b=>({bay_code:b.bay_code,status:b.status}))};
}

function bindIdentity(body,user,roleField,nameField){
  if(Object.hasOwn(body,roleField)&&body[roleField]!==user.role)deny();
  return {...body,[roleField]:user.role,[nameField]:user.username};
}

const BATTERY_ROLES = Object.freeze({
  allocate: new Set(['ops','partner']),
  handover: new Set(['ops','partner','technician']),
  open: new Set(['ops','partner','technician']),
  evidence: new Set(['ops','partner','technician']),
  respond: new Set(['ops','partner','technician','driver']),
  close: new Set(['ops'])
});
const SYNTHETIC_ACTOR_PATTERN=/^[a-z][a-z0-9._-]{1,63}$/;

export function authorizeBatteryMutation({auth,user,kind,body,ledger}){
  const actor=user||{role:body.actor_role,username:body.actor_name};
  if(!Object.hasOwn(BATTERY_ROLES,kind)||!BATTERY_ROLES[kind].has(actor.role))deny();
  if(typeof actor.username!=='string'||!SYNTHETIC_ACTOR_PATTERN.test(actor.username))throw createHttpError(400,'VALIDATION_ERROR');
  const bound=user?bindIdentity(body,user,'actor_role','actor_name'):body;
  if(auth){
    if(kind==='allocate'&&(typeof bound.driver_id!=='string'||!auth.hasAccount(bound.driver_id,'driver')))deny();
    if((kind==='open'||kind==='handover')&&(typeof bound.respondent!=='string'||!auth.hasAccount(bound.respondent)))deny();
    if(kind==='handover'){
      for(const holder of [bound.from_holder,bound.to_holder]){
        if(typeof holder!=='string')throw createHttpError(400,'VALIDATION_ERROR');
        if(holder.startsWith('driver:')&&!auth.hasAccount(holder.slice(7),'driver'))deny();
        if(holder.startsWith('repair:')&&!auth.hasAccount(holder.slice(7),'technician'))deny();
      }
    }
  }
  if(kind==='respond'&&ledger.cases.get(bound.case_id)?.respondent!==actor.username)deny();
  if(kind==='close'&&ledger.cases.get(bound.case_id)?.respondent===actor.username)deny();
  return bound;
}

export function authorizeMutation({db,auth,user,pathname,body,id,action}){
  if(pathname==='/api/demo/reset'||user.role==='driver')deny();
  if(pathname==='/api/simulate/telemetry'){
    if(user.role!=='ops')deny();
    return body;
  }
  if(pathname==='/api/incidents'){
    if(!['ops','partner'].includes(user.role))deny();
    if(body.force_new===true){
      if(user.role!=='ops')deny();
      if(typeof body.force_reason!=='string'||body.force_reason.trim().length<5)throw createHttpError(400,'VALIDATION_ERROR');
    }
    return bindIdentity(body,user,'reporter_role','reporter_name');
  }
  if(user.role==='partner'&&!PARTNER_ACTIONS.has(action))deny();
  if(user.role==='technician'){
    if(!TECH_ACTIONS.has(action))deny();
    const row=db.prepare(`SELECT h.assigned_tech_name FROM incidents i JOIN handoffs h ON h.id=i.active_handoff_id AND h.incident_id=i.id WHERE i.id=? OR UPPER(i.code)=UPPER(?)`).get(id,id);
    if(row?.assigned_tech_name!==user.username)deny();
  }
  if(action==='assign-tech'){
    if(user.role!=='ops'||typeof body.technician_name!=='string'||!auth.isTechnician(body.technician_name))deny();
    return bindIdentity(body,user,'assigned_by_role','assigned_by');
  }
  if(action==='confirm')return bindIdentity(body,user,'role','confirmed_by');
  return bindIdentity(body,user,'actor_role','actor_name');
}
