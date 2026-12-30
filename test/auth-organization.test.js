import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scryptSync, randomBytes } from 'node:crypto';
import { createApp } from '../src/server/app.js';
import { createLocalHttpServer } from '../src/server/perimeter.js';
import { createOrganizationAuth, AUTH_LIMITS } from '../src/server/auth.js';
import { CONFIG } from '../src/config.js';
import { initDatabase, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';

const PASSWORD=['fixture','only','phrase','2026'].join('-');
function account(username,role){const salt=randomBytes(16);return {username,role,salt:salt.toString('hex'),password_hash:scryptSync(PASSWORD,salt,64).toString('hex')};}
const ACCOUNTS=[account('ops-one','ops'),account('ops-two','ops'),account('partner-one','partner'),account('tech-one','technician'),account('tech-two','technician'),account('driver-one','driver')];
const fixture=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'stationpulse-auth-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const file=path.join(dir,'accounts.json');fs.writeFileSync(file,JSON.stringify({version:1,accounts:ACCOUNTS}),{mode:0o600});return {dir,file};};
async function withServer(t,fn,{demo=false}={}){
  const {file,dir}=fixture(t),db=initDatabase(':memory:');seedDatabase(db);
  const logs=[];const principals=new Map();let time=1000;
  const auth=demo?null:createOrganizationAuth({file,now:()=>time,logger:line=>logs.push(line)});
  const app=createApp({db,auth,logger:line=>logs.push(line)}),server=createLocalHttpServer(app);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}`;
  async function req(route,{method='GET',body,cookie,headers={},sameOrigin=true}={}){
    const res=await fetch(origin+route,{method,headers:{...(body!==undefined?{'Content-Type':'application/json'}:{}),...(cookie?{Cookie:cookie}:{}),...(method==='POST'&&sameOrigin?{Origin:origin}:{}),...headers},...(body!==undefined?{body:JSON.stringify(body)}:{})});
    return {status:res.status,data:await res.json(),cookie:res.headers.get('set-cookie'),replayed:res.headers.get('idempotency-replayed')};
  }
  const login=async(username,password=PASSWORD,options={})=>req('/api/auth/login',{method:'POST',body:{username,password},...options});
  const signIn=async username=>{const response=await login(username);assert.equal(response.status,200,JSON.stringify(response.data));const cookie=response.cookie.split(';')[0];principals.set(cookie,username);return cookie;};
  const post=(route,body,cookie,headers={})=>req(route,{method:'POST',body,cookie,headers:{...(principals.has(cookie)?{'X-StationPulse-Actor':principals.get(cookie)}:{}),...headers}});
  try{await fn({db,auth,req,post,login,signIn,logs,dir,advance:amount=>{time+=amount;}});}
  finally{await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});db.close();}
}

test('account file fails closed for weak permissions, malformed records, duplicate account and symlink, public files',t=>{
  const {dir,file}=fixture(t);
  assert.doesNotThrow(()=>createOrganizationAuth({file}));
  if(typeof process.getuid==='function'){fs.chmodSync(file,0o644);assert.throws(()=>createOrganizationAuth({file}),/Invalid organization account file/);fs.chmodSync(file,0o600);}
  const alias=path.join(dir,'alias.json');fs.symlinkSync(file,alias);assert.throws(()=>createOrganizationAuth({file:alias}),/Invalid organization account file/);
  assert.throws(()=>createOrganizationAuth({file,publicDir:dir}),/Invalid organization account file/);
  const db=initDatabase(':memory:');try{const auth=createOrganizationAuth({file});assert.throws(()=>createApp({db,auth,publicDir:dir}),/outside the public directory/);}finally{db.close();}
  const hard=path.join(dir,'hard.json');fs.linkSync(file,hard);assert.throws(()=>createOrganizationAuth({file}),/Invalid organization account file/);fs.unlinkSync(hard);
  for(const records of [[ACCOUNTS[0],ACCOUNTS[0]],[{...ACCOUNTS[0],username:'INVALID'}],[{...ACCOUNTS[0],password_hash:'NOT_VALID'}],[ACCOUNTS[1],{...ACCOUNTS[2],extra:true}],[ACCOUNTS[2]]]){
    fs.writeFileSync(file,JSON.stringify({version:1,accounts:records}));assert.throws(()=>createOrganizationAuth({file}),/Invalid organization account file/);
  }
});

test('organization mode createApp cannot omit auth while default simulation remains available',t=>{
  const db=initDatabase(':memory:');t.after(()=>db.close());const prior=CONFIG.MODE;CONFIG.MODE='organization';
  try{assert.throws(()=>createApp({db}),/requires organization authentication/);}finally{CONFIG.MODE=prior;}
  assert.doesNotThrow(()=>createApp({db}));
});

test('signed sessions enforce origin, hide secrets, expire absolutely, generic failure and logout',async t=>withServer(t,async({req,post,login,signIn,logs,advance,auth})=>{
  const anon=await req('/api/auth/session');assert.deepEqual(anon.data,{ok:true,data:{mode:'organization',authenticated:false,user:null}});
  assert.equal((await req('/api/health')).status,401);assert.equal((await req('/api/incidents')).status,401);
  const missing=await login('ops-one',PASSWORD,{sameOrigin:false});assert.equal(missing.status,403);
  const malicious=await login('ops-one',PASSWORD,{headers:{Origin:'https://external.invalid'}});assert.equal(malicious.status,403);
  const wrong=await login('ops-one','incorrect-password');const unknown=await login('nobody','incorrect-password');assert.equal(wrong.status,401);assert.deepEqual(wrong.data,unknown.data);assert.equal(wrong.cookie,null);
  const response=await login('ops-one');assert.equal(response.status,200);assert.deepEqual(response.data.data.user,{username:'ops-one',role:'ops'});assert.match(response.cookie,/Path=\/api; HttpOnly; SameSite=Strict; Max-Age=28800/);assert.doesNotMatch(response.cookie,/Domain=/);
  const cookie=response.cookie.split(';')[0];assert.match(cookie,/=[a-f0-9]{64}$/);assert.equal((await req('/api/ready',{cookie})).status,200);
  assert.equal((await req('/api/ready',{cookie:`${cookie}; ${cookie}`})).status,401);
  assert.equal((await req('/api/auth/session',{cookie})).data.data.user.username,'ops-one');
  advance(AUTH_LIMITS.sessionTtlMs-1);assert.equal((await req('/api/health',{cookie})).status,200);advance(1);assert.equal((await req('/api/health',{cookie})).status,401);
  const next=await signIn('ops-one');const denied=await req('/api/auth/logout',{method:'POST',body:{},cookie:next,sameOrigin:false});assert.equal(denied.status,403);
  const loggedOut=await post('/api/auth/logout',{},next);assert.equal(loggedOut.data.data.authenticated,false);assert.match(loggedOut.cookie,/Path=\/api; HttpOnly; SameSite=Strict; Max-Age=0/);assert.equal((await req('/api/ready',{cookie:next})).status,401);
  const material=JSON.stringify(logs)+JSON.stringify(response.data);for(const secret of [PASSWORD,ACCOUNTS[0].password_hash,ACCOUNTS[0].salt,cookie.split('=')[1]])assert.equal(material.includes(secret),false);
  assert.equal(auth.snapshot().sessions,0);
}));

test('driver station projection and role authorization enforce access before every mutation/replay',async t=>withServer(t,async({req,post,signIn,db})=>{
  const driver=await signIn('driver-one'),partner=await signIn('partner-one'),ops=await signIn('ops-one'),ops2=await signIn('ops-two');
  const staleRead=await req('/api/stations',{cookie:driver,headers:{'X-StationPulse-Actor':'ops-one'}});assert.equal(staleRead.status,403);assert.equal(staleRead.data.error.code,'AUTH_ACTOR_CHANGED');
  const stations=await req('/api/stations',{cookie:driver});assert.equal(stations.status,200);assert.equal('batteries'in stations.data.data[0],false);assert.equal('latest_telemetry'in stations.data.data[0],false);assert.equal('status_reason'in stations.data.data[0].bays[0],false);
  for(const route of ['/api/stations/STN-NCR-01','/api/incidents','/api/incidents/INC-1001','/api/audit','/api/dashboard'])assert.equal((await req(route,{cookie:driver})).status,403,route);
  assert.equal((await req('/api/stations/STN-NCR-01/alternatives',{cookie:driver})).status,200);assert.equal((await req('/api/audit/verify',{cookie:driver})).status,200);
  const payload={station_id:'STN-NCR-01',bay_id:'B2',preset:'HEALTHY',age_minutes:0};
  const key={'Idempotency-Key':'shared-user-key'};
  assert.equal((await post('/api/simulate/telemetry',payload,driver,key)).status,403);
  assert.equal((await post('/api/simulate/telemetry',payload,partner,key)).status,403);
  const omitted=await req('/api/simulate/telemetry',{method:'POST',body:payload,cookie:ops});assert.equal(omitted.status,403);assert.equal(omitted.data.error.code,'AUTH_ACTOR_CHANGED');
  const mismatch=await post('/api/simulate/telemetry',payload,ops,{'X-StationPulse-Actor':'ops-two'});assert.equal(mismatch.status,403);assert.equal(mismatch.data.error.code,'AUTH_ACTOR_CHANGED');
  const duplicate=await post('/api/simulate/telemetry',payload,ops,{'X-StationPulse-Actor':'ops-one, ops-one'});assert.equal(duplicate.status,403);assert.equal(duplicate.data.error.code,'AUTH_ACTOR_CHANGED');
  assert.equal((await req('/api/simulate/telemetry',{method:'POST',body:payload,cookie:ops,sameOrigin:false})).status,403);
  const initial=verifyAuditChain(db).total_events;
  const first=await post('/api/simulate/telemetry',payload,ops,key);assert.equal(first.status,201);assert.equal(first.replayed,'false');
  const replay=await post('/api/simulate/telemetry',payload,ops,key);assert.equal(replay.replayed,'true');assert.deepEqual(replay.data,first.data);
  const other=await post('/api/simulate/telemetry',payload,ops2,key);assert.equal(other.status,201);assert.equal(other.replayed,'false');assert.notEqual(other.data.data.telemetry.id,first.data.data.telemetry.id);
  assert.equal((await post('/api/simulate/telemetry',payload,ops,{...key,'X-StationPulse-Actor':'ops-two'})).status,403);
  assert.equal(verifyAuditChain(db).total_events,initial+4);assert.equal(verifyAuditChain(db).valid,true);assert.equal(verifyAuditHistory(db).valid,true);
  const actors=db.prepare("SELECT actor_name FROM audit_events WHERE event_type='AUTHENTICATED_SIMULATION_REQUEST' ORDER BY seq").all().map(row=>row.actor_name);assert.deepEqual(actors,['ops-one','ops-two']);
  assert.equal((await post('/api/demo/reset',{actor_role:'ops',confirmation:'CREATE_NEW_SIMULATION'},ops)).status,403);
}));

test('actor identity cannot be forged; assigned technician only and provisioned technician assignment',async t=>withServer(t,async({req,post,signIn,db})=>{
  const ops=await signIn('ops-one'),partner=await signIn('partner-one'),tech=await signIn('tech-one'),wrong=await signIn('tech-two');
  const assign={assigned_by:'forged-by',assigned_by_role:'ops',technician_name:'tech-one',eta_minutes:20};
  assert.equal((await post('/api/incidents/INC-1002/assign-tech',assign,partner)).status,403);
  assert.equal((await post('/api/incidents/INC-1002/assign-tech',{...assign,technician_name:'unknown-tech'},ops)).status,403);
  const assignment=await post('/api/incidents/INC-1002/assign-tech',assign,ops);assert.equal(assignment.status,200,JSON.stringify(assignment.data));assert.equal(assignment.data.data.handoff.assigned_by,'ops-one');
  const fake={actor_role:'technician',actor_name:'tech-one',note:'Synthetic fixture'};
  assert.equal((await post('/api/incidents/INC-1002/start-repair',fake,wrong)).status,403);
  assert.equal((await post('/api/incidents/INC-1002/start-repair',{...fake,actor_role:'ops'},tech)).status,403);
  const started=await post('/api/incidents/INC-1002/start-repair',{...fake,actor_name:'forged'},tech);assert.equal(started.status,200,JSON.stringify(started.data));
  assert.equal(db.prepare("SELECT actor_name FROM audit_events WHERE event_type='REPAIR_STARTED' AND incident_id='inc_seed_1002'").get().actor_name,'tech-one');
  const check={actor_role:'partner',actor_name:'forged',check_id:'CHK_LED_STATUS',outcome:'PASS'};
  const outcome=await post('/api/incidents/INC-1001/checks',check,partner);assert.equal(outcome.status,200,JSON.stringify(outcome.data));
  const auditRow=db.prepare("SELECT actor_name FROM audit_events WHERE incident_id='inc_seed_1001' AND actor_role='partner' ORDER BY seq DESC LIMIT 1").get();assert.equal(auditRow.actor_name,'partner-one');
  assert.equal((await post('/api/incidents/INC-1002/confirm',{role:'technician',confirmed_by:'tech-one',verification_check_id:'fake',decision:'APPROVE',attestation:true},wrong)).status,403);
  assert.equal((await post('/api/incidents/INC-1001/close',{actor_role:'ops',actor_name:'forged'},partner)).status,403);
  assert.equal((await req('/api/incidents/INC-1002',{cookie:tech})).status,200);
  assert.equal(verifyAuditChain(db).valid,true);assert.equal(verifyAuditHistory(db).valid,true);
}));

test('login attempt and KDF admission are bounded and reset after the monotonic window',async t=>withServer(t,async({login,auth,advance})=>{
  const burst=await Promise.all(Array.from({length:7},()=>login('nobody','incorrect-password')));
  assert.ok(burst.some(row=>row.status===429));assert.ok(burst.some(row=>row.status===401));assert.equal(auth.snapshot().activeKdf,0);
  for(let i=auth.snapshot().attempts;i<AUTH_LIMITS.loginAttempts;i++)assert.equal((await login('nobody','incorrect-password')).status,401);
  assert.equal((await login('ops-one')).status,429);
  advance(AUTH_LIMITS.loginWindowMs);assert.equal((await login('ops-one')).status,200);
}));

test('demo authentication discovery leaves existing anonymous APIs available',async t=>withServer(t,async({req})=>{
  assert.deepEqual((await req('/api/auth/session')).data.data,{mode:'demo',authenticated:false,user:null});assert.equal((await req('/api/health')).status,200);assert.equal((await req('/api/incidents')).status,200);
},{demo:true}));


test('session storage cap fails closed and expired sessions are pruned without retaining raw tokens',async t=>{
  const {file}=fixture(t);let time=0;
  const auth=createOrganizationAuth({file,now:()=>time});
  const req={headers:{}};
  const responses=[];
  const response=()=>({destroyed:false,writableEnded:false,setHeader:(name,value)=>{if(name==='Set-Cookie')responses.push(value);}});
  const body={username:'ops-one',password:PASSWORD};
  for(let i=0;i<AUTH_LIMITS.sessions;i++){
    if(i%AUTH_LIMITS.loginAttempts===0)time+=AUTH_LIMITS.loginWindowMs;
    assert.equal((await auth.login(req,response(),body)).authenticated,true);
  }
  assert.equal(auth.snapshot().sessions,AUTH_LIMITS.sessions);
  await assert.rejects(auth.login(req,response(),body),err=>err.code==='AUTH_SESSION_CAPACITY');
  assert.equal(responses.length,AUTH_LIMITS.sessions);
  time+=AUTH_LIMITS.sessionTtlMs;
  assert.equal(auth.snapshot().sessions,0);
  assert.equal(auth.identify({headers:{cookie:responses[0].split(';')[0]}}),null);
  assert.equal((await auth.login(req,response(),body)).authenticated,true);
});
