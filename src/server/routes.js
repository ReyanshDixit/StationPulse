import { createHash, randomUUID } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { performance } from 'node:perf_hooks';
import { CONFIG, getConfiguredEngineName, isDemoMode, isDeployedMode } from '../config.js';
import { appendAuditEvent, verifyAuditChain, verifyAuditHistory, withTransaction } from '../db/database.js';
import { containsCredentialText } from '../agent/tools.js';
import { getMetrics } from '../services/metrics-service.js';
import { authorizeRead, authorizeMutation, authorizeBatteryMutation, driverStations, driverAlternatives } from './authorization.js';
import { APPROVED_CHECKS, CATEGORY_LABELS } from '../shared/catalog.js';
import { ALLOWED_TRANSITIONS, INCIDENT_STATES, STATE_LABELS } from '../shared/state-machine.js';
import {
  assignTechnician,
  closeIncident,
  confirmClosure,
  createIncident,
  escalateIncident,
  executeCheck,
  getDashboard,
  getIncidentBundle,
  listAuditEvents,
  listIncidents,
  recordRepairEvidence,
  runVerification,
  startRepair,
  submitInfo,
} from '../services/incident-service.js';
import {
  createHttpError,
  getDriverAlternatives,
  getStationDetail,
  listStations,
  simulateTelemetry,
} from '../services/station-service.js';

import { allocateBattery } from '../services/battery-allocation.js';
import { batteryLedger, getCustody, recordHandover, openBatteryCase, addCaseEvidence, respondBatteryCase, closeBatteryCase } from '../services/battery-custody.js';

export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MUTATION_MAX_ENTRIES = 256;
const MUTATION_TTL_MS = 5 * 60 * 1000;
const MUTATION_MAX_INFLIGHT = 16;
const MUTATION_MAX_JOINERS = 16;
const MUTATION_MAX_ENTRY_BYTES = 512 * 1024;
const MUTATION_TOTAL_BYTES = 8 * 1024 * 1024;
const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const PATH_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const staticErrors = Object.freeze({
  INTERNAL_ERROR: 'An unexpected error occurred.',
  AUTH_REQUIRED: 'Sign in to access organization data.',
  AUTH_INVALID_CREDENTIALS: 'Invalid username or password.',
  AUTH_FORBIDDEN: 'This account is not authorized for the requested action.',
  AUTH_ACTOR_CHANGED: 'The signed-in account changed or could not be confirmed. Reload before submitting.',
  AUTH_RATE_LIMITED: 'Sign-in limit reached; retry later.',
  AUTH_SESSION_CAPACITY: 'Local session capacity reached; retry later.',
  REQUEST_ERROR: 'The request could not be completed.',
  VERIFICATION_MODE_REQUIRES_DEMO: 'Forced verification modes require explicit offline demo mode.',
  TELEMETRY_PRESET_REQUIRES_DEMO: 'Telemetry presets require explicit offline demo mode or authenticated organization rehearsal.',
  INVALID_JSON: 'Request body must be a valid UTF-8 JSON object.',
  INVALID_CONTENT_TYPE: 'Content-Type must be application/json with UTF-8 encoding.',
  UNSUPPORTED_CONTENT_ENCODING: 'Compressed request bodies are not supported.',
  PAYLOAD_TOO_LARGE: 'Request body exceeds 1048576 bytes.',
  INVALID_CONTENT_LENGTH: 'Invalid request body length.',
  INVALID_BODY: 'Request body must be a bounded JSON object without forbidden properties.',
  BODY_INCOMPLETE: 'Request body was incomplete.',
  INVALID_PATH_PARAM: 'Invalid URL path parameter.',
  INVALID_QUERY: 'Invalid query parameter.',
  VALIDATION_ERROR: 'Request body does not match the endpoint schema.',
  SYNTHETIC_DATA_REQUIRED: 'Only synthetic records without credential-like text are accepted.',
  STATION_NOT_FOUND: 'Station not found.',
  INCIDENT_NOT_FOUND: 'Incident not found.',
  INVALID_BAY: 'Invalid or duplicate bay identifier.',
  INVALID_PRESET: 'Invalid telemetry preset.',
  INVALID_STOCK_REQUIREMENT: 'Minimum ready packs must be 1–20.',
  BATTERY_ALLOCATION_CAPACITY: 'The local allocation stock bound was exceeded; no allocation was made.',
  CUSTODY_CONFLICT: 'Battery custody or stock state conflicts with the requested action. Review the current ledger.',
  BATTERY_NOT_FOUND: 'Battery not found.',
  CASE_NOT_FOUND: 'Battery case not found.',
  CASE_REQUIREMENTS: 'The case requires recorded evidence, respondent review, and a valid resolution.',
  LEDGER_LIMIT: 'The battery ledger exceeded its bounded review capacity.',
  IDEMPOTENCY_KEY_REQUIRED: 'Battery actions require an Idempotency-Key to make retries safe.',
  ROUTE_NOT_FOUND: 'API endpoint not found.',
  INVALID_STATE: 'Unknown incident state.',
  INVALID_TRANSITION: 'Incident state transition is not permitted.',
  TERMINAL_STATE: 'Closed incidents cannot be modified.',
  SAFETY_LOCKED: 'Guided checks are blocked by the safety gate.',
  HANDOFF_FAILED: 'Bounded draft preparation failed.',
  LOCK_FAILED: 'Bounded simulated bay lock failed.',
  CHECK_SCOPE_DENIED: 'Check is not permitted for this incident state or category.',
  CHECK_RECORD_FAILED: 'Bounded simulated check recording failed.',
  UNAPPROVED_CHECK: 'Check is not in the approved diagnostic catalog.',
  TELEMETRY_NOT_FRESH: 'Fresh scoped simulated telemetry is required.',
  TECHNICIAN_EVIDENCE_REQUIRED: 'Assigned technician completion is required.',
  FORBIDDEN_ROLE: 'The simulated role is not permitted to complete this action.',
  AGENT_CANNOT_CLOSE: 'Only human simulated roles may close incidents.',
  AGENT_CANNOT_CONFIRM: 'Only human simulated roles may confirm incidents.',
  ATTESTATION_REQUIRED: 'Explicit human attestation is required.',
  INVALID_STATE_FOR_CONFIRMATION: 'Closure confirmation requires VERIFIED state.',
  STALE_CONFIRMATION: 'Review the exact current valid verification check before confirming.',
  CLOSURE_GATE_BLOCKED: 'Closure blocked by the deterministic closure gate.',
  RESTORE_FAILED: 'Atomic simulated bay restoration failed.',
  AUDIT_CHAIN_INVALID: 'Audit integrity or replay check failed.',
  STREAM_STATE_DENIED: 'The stream is not permitted for this incident state.',
  STALE_TRIAGE: 'Incident evidence changed; review the current simulation state before retrying.',
  STALE_STREAM: 'Incident revision changed; review the current simulation state before retrying.',
  CHECK_EVIDENCE_DENIED: 'Guided check evidence is not the latest permitted record.',
  SIMULATION_SCOPE_DENIED: 'Only simulated stations are supported.',
  NOT_READY: 'The simulation database is not ready or its audit history is invalid.',
  RESET_REQUIRES_NEW_GENERATION: 'Confirm a new isolated simulation generation; existing audit history is preserved.',
  RESET_BUSY: 'Other simulation requests are still active; retry after they finish.',
  RESET_AUDIT_INVALID: 'Existing audit history cannot be verified. Preserve it and start a separate simulation database.',
  RESET_GENERATION_LIMIT: 'Simulation generation retention limit reached; preserve existing history.',
  RESET_UNAVAILABLE: 'A new isolated simulation generation cannot be created.',
  DEMO_REQUIRES_OFFLINE: 'Guided demo requires deterministic offline mode. Start a separate local offline demo process.',
  IDEMPOTENCY_KEY_INVALID: 'Idempotency-Key must contain 1 to 128 permitted ASCII characters.',
  IDEMPOTENCY_CONFLICT: 'This Idempotency-Key was already used for a different request.',
  IDEMPOTENCY_CAPACITY: 'Idempotency capacity is temporarily exhausted; retry after the indicated interval.',
  IDEMPOTENCY_RESULT_UNAVAILABLE: 'The operation completed but its result could not be retained within the replay bound; inspect the current simulation state before retrying.',
  MUTATION_RESULT_UNAVAILABLE: 'The operation completed but its result is unavailable; inspect the current simulation state before retrying.',
  RESPONSE_TOO_LARGE: 'The requested representation exceeds the local response budget; request a smaller scope.',
  MUTATION_BUSY: 'Too many simulation mutations are active; retry later.',
  BAD_URL: 'Invalid request URL.',
  BAD_HOST: 'Invalid request host.',
  HOST_DENIED: 'Request host is not allowed.',
  ORIGIN_DENIED: 'Request origin is not allowed.',
  FORBIDDEN_HOST: 'Request host is not allowed.',
  FORBIDDEN_ORIGIN: 'Request origin is not allowed.',
  INVALID_REQUEST_ID: 'Invalid request identifier.',
  RATE_LIMITED: 'Request rate limit exceeded.',
  REQUEST_TIMEOUT: 'Request timed out.',
  REQUEST_CAPACITY: 'Request capacity exhausted.',
  METHOD_NOT_ALLOWED: 'Request method is not allowed.'
});
const gatePredicates = ['verification_present','verification_passed','verification_fresh','verification_newer_than_repair','no_safety_lock','state_ready_to_close','human_confirmation_approved'];
const gateReasons = new Set([
  'No verification check record provided.',
  'health_ok is not OK.',
  'charge_cycle_ok is not OK.',
  'soh_ok is not OK.',
  'Verification result is not PASS.',
  'Invalid or below-threshold charge voltage.',
  'Invalid or below-threshold charge current.',
  'Invalid or above-threshold temperature.',
  'Verification evidence does not match the complete simulated incident scope.',
  'Newer unsafe or invalid telemetry invalidates passing verification.',
  'Verification is missing, stale, expired or invalid.',
  'Verification requires qualifying completed repair or a safe guided resolution, and correct evidence ordering.',
  'Safety lock requires later assigned technician completed repair and verification in the same incident scope.',
  'Incident must be VERIFIED before closure.',
  'Human approval with attestation must reference the exact latest verification.'
]);

function publicError(err) {
  let statusCode = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode <= 599 ? err.statusCode : 500;
  const code = statusCode === 500 ? 'INTERNAL_ERROR' : (typeof err?.code === 'string' && Object.hasOwn(staticErrors,err.code) ? err.code : 'REQUEST_ERROR');
  const error = {code,message:staticErrors[code]};
  if (code === 'VALIDATION_ERROR') error.details = {error_count:Array.isArray(err.details)?Math.min(err.details.length,100):1};
  if (code === 'UNAPPROVED_CHECK') error.details = {approved_check_ids:APPROVED_CHECKS.map(c=>c.id)};
  if (code === 'CLOSURE_GATE_BLOCKED' && err.details?.gate) {
    const gate=err.details.gate;
    error.details={gate:{allowed:false,
      checks:Object.fromEntries(gatePredicates.map(key=>[key,gate.checks?.[key]===true])),
      reasons:Array.isArray(gate.reasons)?[...new Set(gate.reasons.slice(0,32).map(reason=>gateReasons.has(reason)?reason:'A deterministic closure predicate failed.'))]:['A deterministic closure predicate failed.']}};
  }
  if (code === 'NOT_READY') error.details={audit_chain:{valid:false},status:'not_ready'};
  return {statusCode,payload:{ok:false,error}};
}

function ensureRequestId(res) {
  if (!res.getHeader('X-Request-ID')) res.setHeader('X-Request-ID',randomUUID());
}

function sendSerialized(res,statusCode,body) {
  if (res.destroyed || res.writableEnded) return;
  ensureRequestId(res);
  res.writeHead(statusCode,{
    'Content-Type':'application/json; charset=utf-8',
    'Content-Length':Buffer.byteLength(body),
    'Cache-Control':'no-store'
  });
  res.end(body);
}

export function encodeBoundedJson(value, maxBytes = MAX_RESPONSE_BYTES) {
  let bytes = 0;
  let tail = '';
  const parts = [];
  const ancestors = new Set();
  const exceeds = () => createHttpError(503,'RESPONSE_TOO_LARGE');
  const append = (text) => {
    bytes += Buffer.byteLength(text,'utf8');
    if (bytes > maxBytes) throw exceeds();
    tail += text;
    if (tail.length >= 16384) { parts.push(tail); tail = ''; }
  };
  const omitted = v => v === undefined || typeof v === 'function' || typeof v === 'symbol';
  function visit(v, depth) {
    if (depth > 64) throw createHttpError(500,'INTERNAL_ERROR');
    if (v === null || typeof v === 'boolean' || typeof v === 'number') { append(JSON.stringify(v)); return; }
    if (typeof v === 'string') {
      if (v.length + 2 > maxBytes - bytes) throw exceeds();
      append(JSON.stringify(v)); return;
    }
    if (omitted(v)) { append('null'); return; }
    if (typeof v !== 'object' || ancestors.has(v)) throw createHttpError(500,'INTERNAL_ERROR');
    if (v instanceof Date) { visit(v.toJSON(), depth + 1); return; }
    ancestors.add(v);
    if (Array.isArray(v)) {
      append('[');
      for (let i=0; i<v.length; i++) {
        if (i) append(',');
        visit(v[i],depth+1);
      }
      append(']');
    } else {
      append('{'); let first = true;
      for (const key of Object.keys(v)) {
        const child = v[key];
        if (omitted(child)) continue;
        if (!first) append(',');
        first = false;
        visit(key,depth+1); append(':'); visit(child,depth+1);
      }
      append('}');
    }
    ancestors.delete(v);
  }
  visit(value,0);
  parts.push(tail);
  return parts.join('');
}

export function sendJson(res,statusCode,payload) {
  let body;
  try { body = encodeBoundedJson(payload); }
  catch(err) {
    const safe = publicError(err);
    return sendSerialized(res,safe.statusCode,JSON.stringify(safe.payload));
  }
  return sendSerialized(res,statusCode,body);
}

export function sendOk(res,data,statusCode=200) {
  return sendJson(res,statusCode,{ok:true,data});
}

export function sendError(res,err) {
  const response=publicError(err);
  if ([413,415].includes(response.statusCode)) res.setHeader('Connection','close');
  return sendJson(res,response.statusCode,response.payload);
}

function boundedJsonObject(value) {
  if (!value || typeof value!=='object' || Array.isArray(value)) return false;
  const pending=[[value,0]];
  let nodes=0;
  while (pending.length) {
    const [v,depth]=pending.pop();
    if (++nodes>20000 || depth>32) return false;
    if (typeof v==='number' && !Number.isFinite(v)) return false;
    if (!v || typeof v!=='object') continue;
    for (const key of Object.keys(v)) {
      if (['__proto__','prototype','constructor'].includes(key)) return false;
      pending.push([v[key],depth+1]);
      if (pending.length>20000) return false;
    }
  }
  return true;
}

function drainRejected(req) {
  req.on('error',()=>{});
  req.resume();
}

export async function readJsonBody(req) {
  const length=req.headers['content-length'];
  if (length!==undefined && (typeof length!=='string' || !/^\d+$/.test(length))) {
    drainRejected(req);
    throw createHttpError(400,'INVALID_CONTENT_LENGTH');
  }
  if (length!==undefined && BigInt(length)>BigInt(MAX_BODY_BYTES)) {
    drainRejected(req);
    throw createHttpError(413,'PAYLOAD_TOO_LARGE');
  }
  const type=req.headers['content-type'];
  if (typeof type!=='string' || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(type)) {
    drainRejected(req);
    throw createHttpError(415,'INVALID_CONTENT_TYPE');
  }
  const encoding=req.headers['content-encoding'];
  if (encoding!==undefined && (typeof encoding!=='string'||encoding.toLowerCase()!=='identity')) {
    drainRejected(req);
    throw createHttpError(415,'UNSUPPORTED_CONTENT_ENCODING');
  }
  return new Promise((resolve,reject)=>{
    let total=0;
    let settled=false;
    const capacity=length===undefined?MAX_BODY_BYTES:Number(length);
    let buffer=null;
    const fail=(err)=>{
      if (settled) return;
      settled=true;
      buffer=null;
      reject(err);
    };
    req.on('data',chunk=>{
      if (settled) return;
      if (total+chunk.length>MAX_BODY_BYTES) { fail(createHttpError(413,'PAYLOAD_TOO_LARGE')); return; }
      if (total+chunk.length>capacity) { fail(createHttpError(400,'BODY_INCOMPLETE')); return; }
      if (!buffer) buffer=Buffer.allocUnsafe(capacity);
      chunk.copy(buffer,total);
      total+=chunk.length;
    });
    req.on('aborted',()=>fail(createHttpError(400,'BODY_INCOMPLETE')));
    req.on('error',()=>fail(createHttpError(400,'BODY_INCOMPLETE')));
    req.on('end',()=>{
      if (settled) return;
      if (length!==undefined && BigInt(length)!==BigInt(total)) { fail(createHttpError(400,'BODY_INCOMPLETE')); return; }
      let value;
      try {
        const raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(buffer?buffer.subarray(0,total):Buffer.alloc(0));
        value=JSON.parse(raw);
      } catch { fail(createHttpError(400,'INVALID_JSON')); return; }
      if (!boundedJsonObject(value)) { fail(createHttpError(400,'INVALID_BODY')); return; }
      settled=true;
      buffer=null;
      resolve(value);
    });
  });
}

function safeDecode(segment) {
  let value;
  try { value=decodeURIComponent(segment); } catch { throw createHttpError(400,'INVALID_PATH_PARAM'); }
  if (!PATH_ID_PATTERN.test(value)) throw createHttpError(400,'INVALID_PATH_PARAM');
  return value;
}

function auditStatus(db) {
  const integrity=verifyAuditChain(db);
  const semantic=verifyAuditHistory(db);
  let custody=null;
  if(db.prepare("SELECT 1 AS present FROM audit_events WHERE event_type GLOB 'BATTERY_*' LIMIT 1").get()){
    custody={valid:false,reason:'Battery custody replay failed.'};
    if(integrity.valid&&semantic.valid){
      try{batteryLedger(db);custody={valid:true};}catch{}
    }
  }
  const valid=integrity.valid&&semantic.valid&&custody?.valid!==false;
  return {valid,hash_valid:integrity.valid===true,total_events:integrity.total_events,
    ...(integrity.valid?{head_hash:integrity.head_hash,verified_at:integrity.verified_at}:{broken_at_seq:integrity.broken_at_seq}),
    semantic_history:semantic.valid?{valid:true,total_incidents:semantic.total_incidents}:{valid:false,broken_at_seq:semantic.broken_at_seq,reason:'Semantic incident replay failed.'},
    ...(custody?{custody_history:custody}:{}),
    ...(!valid?{reason:!integrity.valid?'Audit hash integrity failed.':!semantic.valid?'Semantic incident replay failed.':'Battery custody replay failed.'}:{})};
}

function readiness(db) {
  try {
    const audit=auditStatus(db);
    const stationCount=db.prepare('SELECT count(*) n FROM stations WHERE is_simulated=1').get().n;
    const queryOnly=db.prepare('PRAGMA query_only').get().query_only===1;
    const ready=Boolean(stationCount>0 && audit.total_events>0 && audit.valid && !queryOnly);
    return {ready,audit_chain:audit};
  } catch {
    return {ready:false,audit_chain:{valid:false,hash_valid:false,semantic_history:{valid:false},reason:'Simulation database unavailable.'}};
  }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return '['+value.map(canonicalJson).join(',')+']';
  if (value && typeof value==='object') return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonicalJson(value[key])).join(',')+'}';
  return JSON.stringify(value);
}

function encodeReply(reply, maxBytes) {
  return Object.freeze({statusCode:reply.statusCode,body:encodeBoundedJson(reply.payload,maxBytes)});
}

export function createApiMutationStore({now=()=>performance.now()}={}) {
  const entries=new Map();
  let active=0;
  let joining=0;
  let bytes=0;
  let peakActive=0;
  let peakJoining=0;
  let peakBytes=0;
  let peakEntries=0;
  let executed=0;
  let replayed=0;
  let rejected=0;
  function prune() {
    const cutoff=now()-MUTATION_TTL_MS;
    for (const [key,entry] of entries)
      if (entry.finishedAt!==null && entry.finishedAt<=cutoff) { bytes-=entry.bytes; entries.delete(key); }
  }
  function deny(code,status) { rejected++; throw createHttpError(status,code); }
  async function execute(key, fingerprint, operation) {
    prune();
    const digest=key===null?null:createHash('sha256').update(key).digest('hex');
    if (digest!==null && entries.has(digest)) {
      const entry=entries.get(digest);
      if (entry.fingerprint!==fingerprint) deny('IDEMPOTENCY_CONFLICT',409);
      if (entry.reply) { replayed++; return {reply:entry.reply,replayed:true}; }
      if (joining>=MUTATION_MAX_JOINERS) deny('MUTATION_BUSY',429);
      joining++;
      peakJoining=Math.max(peakJoining,joining);
      try { const reply=await entry.promise; replayed++; return {reply,replayed:true}; }
      finally { joining--; }
    }
    if (active>=MUTATION_MAX_INFLIGHT) deny('MUTATION_BUSY',429);
    if (digest!==null && (entries.size>=MUTATION_MAX_ENTRIES || bytes+MUTATION_MAX_ENTRY_BYTES>MUTATION_TOTAL_BYTES)) deny('IDEMPOTENCY_CAPACITY',429);
    active++;
    executed++;
    peakActive=Math.max(peakActive,active);
    const maxBytes=digest===null?MAX_RESPONSE_BYTES:MUTATION_MAX_ENTRY_BYTES;
    const run=async()=>{
      let reply;
      try { reply=await operation(); }
      catch(err) { return encodeReply(publicError(err),maxBytes); }
      try { return encodeReply(reply,maxBytes); }
      catch { return encodeReply(publicError(createHttpError(503,digest===null?'MUTATION_RESULT_UNAVAILABLE':'IDEMPOTENCY_RESULT_UNAVAILABLE')),maxBytes); }
    };
    if (digest===null) {
      try { return {reply:await run(),replayed:false}; }
      finally { active--; }
    }
    const entry={fingerprint,finishedAt:null,bytes:MUTATION_MAX_ENTRY_BYTES,promise:null,reply:null};
    bytes+=entry.bytes;
    entries.set(digest,entry);
    peakBytes=Math.max(peakBytes,bytes);
    peakEntries=Math.max(peakEntries,entries.size);
    entry.promise=Promise.resolve().then(run).then(reply=>{
      if (reply.body.includes('VERIFICATION_MODE_REQUIRES_DEMO')) {
        bytes-=entry.bytes; entries.delete(digest); return reply;
      }
      const size=Buffer.byteLength(reply.body,'utf8');
      bytes+=size-entry.bytes;
      entry.bytes=size;
      entry.reply=reply;
      entry.finishedAt=now();
      return reply;
    }).finally(()=>{ active--; });
    return {reply:await entry.promise,replayed:false};
  }
  function snapshot() {
    prune();
    return Object.freeze({active,joining,entries:entries.size,reserved_bytes:bytes,peak_active:peakActive,peak_joining:peakJoining,peak_reserved_bytes:peakBytes,peak_entries:peakEntries,executed,replayed,rejected});
  }
  return Object.freeze({execute,snapshot});
}
const fallbackStores=new WeakMap();
const generationIds=new WeakMap();
function generationFor(db) {
  if (!generationIds.has(db)) generationIds.set(db,randomUUID());
  return generationIds.get(db);
}
function storeFor(db,store) {
  if (store) return store;
  if (!fallbackStores.has(db)) fallbackStores.set(db,createApiMutationStore());
  return fallbackStores.get(db);
}

function keyFor(req) {
  const key=req.headers['idempotency-key'];
  if (key===undefined) return null;
  if (typeof key!=='string' || !KEY_PATTERN.test(key)) throw createHttpError(400,'IDEMPOTENCY_KEY_INVALID');
  return key;
}

function queryInt(url,name,fallback,min,max) {
  const values=url.searchParams.getAll(name);
  if (!values.length) return fallback;
  const value=values[0];
  if (values.length!==1 || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value)<min || Number(value)>max) throw createHttpError(400,'INVALID_QUERY');
  return Number(value);
}

function queryToken(url,name,values=null) {
  const list=url.searchParams.getAll(name);
  if (!list.length) return undefined;
  if (list.length!==1 || !PATH_ID_PATTERN.test(list[0]) || (values && !values.includes(list[0]))) throw createHttpError(400,'INVALID_QUERY');
  return list[0];
}

const INCIDENT_ACTIONS = Object.freeze({
  info:submitInfo,checks:executeCheck,escalate:escalateIncident,'assign-tech':assignTechnician,
  'start-repair':startRepair,'repair-evidence':recordRepairEvidence,verify:runVerification,confirm:confirmClosure,close:closeIncident
});
const BATTERY_ACTIONS = Object.freeze({
  allocate:allocateBattery,handover:recordHandover,open:openBatteryCase,
  evidence:addCaseEvidence,respond:respondBatteryCase,close:closeBatteryCase
});
function batteryMutation(pathname) {
  if(pathname==='/api/batteries/allocate')return {kind:'allocate'};
  if(pathname==='/api/batteries/handover')return {kind:'handover'};
  if(pathname==='/api/batteries/cases')return {kind:'open'};
  const match=pathname.match(/^\/api\/batteries\/cases\/([^/]+)\/(evidence|respond|close)$/);
  return match?{kind:match[2],caseId:safeDecode(match[1])}:null;
}
const ok=(data,statusCode=200)=>({statusCode,payload:{ok:true,data}});
async function handleMutation(req,res,{db,url,pathname,rotateGeneration,idempotencyStore,auth,user,requestId}) {
  const incMatch=pathname.match(/^\/api\/incidents\/([^/]+)\/([^/]+)$/);
  const reset=pathname==='/api/demo/reset';
  const batteryRoute=batteryMutation(pathname);
  if(batteryRoute&&url.searchParams.size){drainRejected(req);throw createHttpError(400,'INVALID_QUERY');}
  if (!batteryRoute && pathname!=='/api/incidents' && pathname!=='/api/simulate/telemetry' && !reset && !(incMatch&&Object.hasOwn(INCIDENT_ACTIONS,incMatch[2]))) {
    drainRejected(req); throw createHttpError(404,'ROUTE_NOT_FOUND');
  }
  if (reset && !req.headers['transfer-encoding'] && (!req.headers['content-length'] || req.headers['content-length']==='0')) {
    drainRejected(req); throw createHttpError(409,'RESET_REQUIRES_NEW_GENERATION');
  }
  let body=await readJsonBody(req);
  const orgId=auth&&incMatch?safeDecode(incMatch[1]):undefined,action=incMatch?.[2];
  if(batteryRoute){
    if(auth&&auth.identify(req)?.username!==user.username)throw createHttpError(401,'AUTH_REQUIRED');
    if(containsCredentialText(body))throw createHttpError(400,'SYNTHETIC_DATA_REQUIRED');
    if(batteryRoute.caseId!==undefined){
      if(Object.hasOwn(body,'case_id')&&body.case_id!==batteryRoute.caseId)throw createHttpError(400,'VALIDATION_ERROR');
      body={...body,case_id:batteryRoute.caseId};
    }
    if(!readiness(db).ready)throw createHttpError(409,'AUDIT_CHAIN_INVALID');
    body=authorizeBatteryMutation({auth,user,kind:batteryRoute.kind,body,ledger:batteryLedger(db)});
  }else if(auth){
    if(auth.identify(req)?.username!==user.username)throw createHttpError(401,'AUTH_REQUIRED');
    if(containsCredentialText(body))throw createHttpError(400,'SYNTHETIC_DATA_REQUIRED');
    body=authorizeMutation({db,auth,user,pathname,body,id:orgId,action});
  }
  const clientKey=keyFor(req);
  if(batteryRoute&&clientKey===null)throw createHttpError(400,'IDEMPOTENCY_KEY_REQUIRED');
  const key=auth&&clientKey!==null?createHash('sha256').update(canonicalJson([user.username,clientKey])).digest('hex'):clientKey;
  const fingerprint=key===null?null:createHash('sha256').update(canonicalJson({method:'POST',pathname,query:[...url.searchParams.entries()].sort(),body,generation:reset?null:generationFor(db)})).digest('hex');
  const operation=async()=>{
    if(auth){
      if(auth.identify(req)?.username!==user.username)throw createHttpError(401,'AUTH_REQUIRED');
      if(!batteryRoute)authorizeMutation({db,auth,user,pathname,body,id:orgId,action});
    }
    if (batteryRoute) {
      if(!readiness(db).ready)throw createHttpError(409,'AUDIT_CHAIN_INVALID');
      authorizeBatteryMutation({auth,user,kind:batteryRoute.kind,body,ledger:batteryLedger(db)});
      const result=await BATTERY_ACTIONS[batteryRoute.kind](db,body);
      if(user?.role==='driver'&&batteryRoute.kind==='respond'){
        const ownCase=getCustody(db,user).cases.find(item=>item.case_id===body.case_id);
        if(!ownCase)throw createHttpError(503,'MUTATION_RESULT_UNAVAILABLE');
        return ok({outcome:result.outcome,case_id:body.case_id,case:ownCase});
      }
      return ok(result);
    }
    if (reset) {
      if (isDeployedMode()) throw createHttpError(403, 'AUTH_FORBIDDEN');
      const offlineDemo = Object.hasOwn(body, 'offline_demo');
      if (Object.keys(body).length !== (offlineDemo ? 3 : 2) || body.actor_role !== 'ops' ||
          body.confirmation !== 'CREATE_NEW_SIMULATION' || (offlineDemo && body.offline_demo !== true) ||
          typeof rotateGeneration !== 'function') {
        throw createHttpError(409, 'RESET_REQUIRES_NEW_GENERATION');
      }
      if (offlineDemo && !isDemoMode()) throw createHttpError(409, 'DEMO_REQUIRES_OFFLINE');
      return ok(await rotateGeneration());
    }
    if (!readiness(db).ready) throw createHttpError(409,'AUDIT_CHAIN_INVALID');
    if (containsCredentialText(body)) throw createHttpError(400,'SYNTHETIC_DATA_REQUIRED');
    if (pathname==='/api/simulate/telemetry') {
      return ok(withTransaction(db,()=>{
        if (typeof body.station_id==='string') {
          const station=db.prepare('SELECT is_simulated FROM stations WHERE id=?').get(body.station_id);
          if (station && station.is_simulated!==1) throw createHttpError(403,'SIMULATION_SCOPE_DENIED');
        }
        const result=simulateTelemetry(db,body,{authenticated:Boolean(auth&&user)});
        if(auth)appendAuditEvent(db,{eventType:'AUTHENTICATED_SIMULATION_REQUEST',actorRole:user.role,actorName:user.username,payload:{station_id:result.station_id,telemetry_id:result.telemetry.id}});
        return result;
      }),201);
    }
    if (pathname==='/api/incidents') {
      if (typeof body.station_id==='string') {
        const station=db.prepare('SELECT is_simulated FROM stations WHERE id=?').get(body.station_id);
        if (station && station.is_simulated!==1) throw createHttpError(403,'SIMULATION_SCOPE_DENIED');
      }
      const result=await createIncident(db,body,{requestId});
      return ok(result,result.duplicate?200:201);
    }
    const id=orgId??safeDecode(incMatch[1]);
    const station=db.prepare("SELECT s.is_simulated FROM incidents i JOIN stations s ON s.id=i.station_id WHERE i.id=? OR UPPER(i.code)=UPPER(?) LIMIT 1").get(id,id);
    if (station && station.is_simulated!==1) throw createHttpError(403,'SIMULATION_SCOPE_DENIED');
    return ok(await INCIDENT_ACTIONS[incMatch[2]](db,id,body,{requestId}));
  };
  try {
    const {reply,replayed}=await storeFor(db,idempotencyStore).execute(key,fingerprint,operation);
    if (key!==null) res.setHeader('Idempotency-Replayed',replayed?'true':'false');
    return sendSerialized(res,reply.statusCode,reply.body);
  } catch(err) {
    if (err?.code==='IDEMPOTENCY_CAPACITY') res.setHeader('Retry-After',String(MUTATION_TTL_MS/1000));
    if (err?.code==='MUTATION_BUSY') res.setHeader('Retry-After','1');
    throw err;
  }
}

const readyCache=new WeakMap();
export async function handleApiRequest(req, res, { db, url, rotateGeneration, idempotencyStore, auth, oidc, origin, requestId } = {}) {
  const method = (req.method || 'GET').toUpperCase();
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  ensureRequestId(res);
  try {
    if(isDeployedMode()&&method==='GET'&&pathname==='/api/ready'){
      let cached=readyCache.get(db);
      if(!cached||Date.now()-cached.at>=5000){cached={at:Date.now(),status:readiness(db)};readyCache.set(db,cached);}
      const status=cached.status;
      if(!status.ready)throw createHttpError(503,'NOT_READY');
      return sendOk(res,{status:'ready'});
    }
    if(pathname==='/api/auth/session'&&method==='GET')return sendOk(res,auth?auth.session(req):{mode:'demo',authenticated:false,user:null});
    if(auth&&method==='POST'&&(!origin||req.headers.origin!==origin)){drainRejected(req);throw createHttpError(403,'ORIGIN_DENIED');}
    if(auth&&oidc&&method==='GET'&&pathname==='/api/auth/oidc/start'){
      const {location,state}=await oidc.start();
      res.writeHead(302,{Location:location,'Set-Cookie':`stationpulse_oidc_state=${state}; Path=/api/auth/oidc; HttpOnly; SameSite=Lax; Max-Age=300${isDeployedMode()?'; Secure':''}`});
      return res.end();
    }
    if(auth&&oidc&&method==='GET'&&pathname==='/api/auth/oidc/callback'){
      const cookieState=(req.headers.cookie||'').split(';').map(v=>v.trim()).find(v=>v.startsWith('stationpulse_oidc_state='))?.slice(24);
      if(!cookieState||cookieState!==url.searchParams.get('state'))throw createHttpError(401,'OIDC_DENIED');
      try{const user=await oidc.callback({code:url.searchParams.get('code'),state:url.searchParams.get('state')});const result=auth.issueSession(req,res,user);const sessionCookie=res.getHeader('Set-Cookie');res.setHeader('Set-Cookie',[sessionCookie,'stationpulse_oidc_state=; Path=/api/auth/oidc; HttpOnly; SameSite=Lax; Max-Age=0']);return sendOk(res,result);}
      catch{throw createHttpError(401,'OIDC_DENIED');}
    }
    if(auth&&method==='POST'&&pathname==='/api/auth/login')return sendOk(res,await auth.login(req,res,await readJsonBody(req)));
    if(auth&&method==='POST'&&pathname==='/api/auth/logout'){
      const body=await readJsonBody(req);
      if(Object.keys(body).length!==0)throw createHttpError(400,'VALIDATION_ERROR');
      return sendOk(res,auth.logout(req,res));
    }
    const user=auth?auth.identify(req):null;
    if(auth&&!user){drainRejected(req);throw createHttpError(401,'AUTH_REQUIRED');}
    if(auth&&(method==='POST'||(method==='GET'&&req.headers['x-stationpulse-actor']!==undefined))&&(req.headers['x-stationpulse-actor']!==user.username||(req.headersDistinct?.['x-stationpulse-actor']?.length??1)!==1)){drainRejected(req);throw createHttpError(403,'AUTH_ACTOR_CHANGED');}
    if(auth&&method==='GET')authorizeRead(user,pathname);
    if (method === 'POST') return await handleMutation(req,res,{db,url,pathname,rotateGeneration,idempotencyStore,auth,user,requestId:requestId||res.getHeader('X-Request-ID')});
    if (method !== 'GET') { drainRejected(req); throw createHttpError(405,'METHOD_NOT_ALLOWED'); }
    if (pathname === '/api/ready') {
      const status=readiness(db);
      if (!status.ready) throw createHttpError(503,'NOT_READY');
      return sendOk(res,{status:'ready',mode:'simulation',audit_chain:status.audit_chain});
    }
    // Health & Catalog
    if (method === 'GET' && pathname === '/api/health') {
      return sendOk(res, {
        status: 'ok',
        mode: 'simulation',
        engine: getConfiguredEngineName(),
        demo_mode: isDemoMode(),
        audit_chain: readiness(db).audit_chain,
      });
    }

    if (method === 'GET' && pathname === '/api/catalog') {
      return sendOk(res, {
        categories: CATEGORY_LABELS,
        approved_checks: APPROVED_CHECKS,
        states: INCIDENT_STATES,
        state_labels: STATE_LABELS,
        allowed_transitions: ALLOWED_TRANSITIONS,
        config: {
          max_telemetry_age_ms: CONFIG.MAX_TELEMETRY_AGE_MS,
          max_verification_check_age_ms: CONFIG.MAX_VERIFICATION_CHECK_AGE_MS,
          duplicate_report_window_ms: CONFIG.DUPLICATE_REPORT_WINDOW_MS,
          min_agent_confidence: CONFIG.MIN_AGENT_CONFIDENCE,
          max_failed_guided_checks: CONFIG.MAX_FAILED_GUIDED_CHECKS,
          max_failed_verifications: CONFIG.MAX_FAILED_VERIFICATIONS,
          max_safe_temp_c: CONFIG.MAX_SAFE_TEMP_C,
          min_safe_voltage_v: CONFIG.MIN_SAFE_VOLTAGE_V,
          max_safe_voltage_v: CONFIG.MAX_SAFE_VOLTAGE_V,
          min_passing_charge_voltage_v: CONFIG.MIN_PASSING_CHARGE_VOLTAGE_V,
          min_passing_charge_current_a: CONFIG.MIN_PASSING_CHARGE_CURRENT_A,
          swaps_per_bay_per_hour: CONFIG.SWAPS_PER_BAY_PER_HOUR,
        },
      });
    }

    // Dashboard
    if (method === 'GET' && pathname === '/api/dashboard') {
      return sendOk(res, getDashboard(db));
    }

    if (method === 'GET' && pathname === '/api/metrics') {
      if (url.searchParams.size) throw createHttpError(400, 'INVALID_QUERY');
      return sendOk(res, getMetrics(db));
    }

    if (method === 'GET' && pathname === '/api/batteries/custody') {
      if (url.searchParams.size)throw createHttpError(400,'INVALID_QUERY');
      if (!readiness(db).ready)throw createHttpError(409,'AUDIT_CHAIN_INVALID');
      return sendOk(res,getCustody(db,user));
    }

    // Stations
    if (method === 'GET' && pathname === '/api/stations') {
      const stations=listStations(db);
      return sendOk(res,user?.role==='driver'?driverStations(stations):stations);
    }

    const stationAltMatch = pathname.match(/^\/api\/stations\/([^/]+)\/alternatives$/);
    if (method === 'GET' && stationAltMatch) {
      const stationId = safeDecode(stationAltMatch[1]);
      const minCharged = queryInt(url,'min_charged_batteries',1,1,20);
      const alternatives=getDriverAlternatives(db,stationId,{minChargedBatteries:minCharged});
      return sendOk(res,user?.role==='driver'?driverAlternatives(alternatives):alternatives);
    }

    const stationMatch = pathname.match(/^\/api\/stations\/([^/]+)$/);
    if (method === 'GET' && stationMatch) {
      const stationId = safeDecode(stationMatch[1]);
      return sendOk(res, getStationDetail(db, stationId));
    }

    // Incidents collection
    if (method === 'GET' && pathname === '/api/incidents') {
      const filters = {
        state: queryToken(url,'state',INCIDENT_STATES),
        station_id: queryToken(url,'station_id'),
        category: queryToken(url,'category',Object.keys(CATEGORY_LABELS)),
      };
      return sendOk(res, listIncidents(db, filters));
    }

    const incMatch = pathname.match(/^\/api\/incidents\/([^/]+)$/);
    if (method === 'GET' && incMatch) {
      const idOrCode = safeDecode(incMatch[1]);
      return sendOk(res, getIncidentBundle(db, idOrCode));
    }

    // Audit trail
    if (method === 'GET' && pathname === '/api/audit') {
      const incidentId = queryToken(url,'incident_id') || null;
      const limit = queryInt(url,'limit',100,1,500);
      return sendOk(res, listAuditEvents(db, { incidentId, limit }));
    }

    if (method === 'GET' && pathname === '/api/audit/verify') {
      return sendOk(res, auditStatus(db));
    }

    throw createHttpError(404, 'ROUTE_NOT_FOUND', `API endpoint not found: ${method} ${pathname}`);
  } catch (err) {
    return sendError(res, err);
  }
}
