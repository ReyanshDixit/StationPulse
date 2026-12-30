import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, scryptSync } from 'node:crypto';
import { createApp } from '../src/server/app.js';
import { createLocalHttpServer } from '../src/server/perimeter.js';
import { createOrganizationAuth } from '../src/server/auth.js';
import { initDatabase, appendAuditEvent, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';

async function withServer(t,run,{organization=true}={}){
  const db=initDatabase(':memory:');
  seedDatabase(db);
  let auth,password,dir;
  const principals=new Map();
  if(organization){
    dir=fs.mkdtempSync(path.join(os.tmpdir(),'stationpulse-three-track-'));
    password=randomBytes(24).toString('hex');
    const identities=[['ops-one','ops'],['partner-one','partner'],['tech-one','technician'],['driver-one','driver'],['driver-two','driver']];
    const accounts=identities.map(([username,role])=>{
      const salt=randomBytes(16);
      return {username,role,salt:salt.toString('hex'),password_hash:scryptSync(password,salt,64).toString('hex')};
    });
    const file=path.join(dir,'accounts.json');
    fs.writeFileSync(file,JSON.stringify({version:1,accounts}),{mode:0o600});
    auth=createOrganizationAuth({file});
  }
  const server=createLocalHttpServer(createApp({db,auth,logger:()=>{}}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}`;
  let nextKey=0;
  async function req(route,{method='GET',body,cookie,key,headers={},sameOrigin=true}={}){
    const response=await fetch(origin+route,{method,headers:{
      ...(body!==undefined?{'Content-Type':'application/json'}:{}),
      ...(method==='POST'&&sameOrigin?{Origin:origin}:{}),
      ...(cookie?{Cookie:cookie}:{}),
      ...(cookie&&principals.has(cookie)?{'X-StationPulse-Actor':principals.get(cookie)}:{}),
      ...(key===undefined||key===null?{}:{'Idempotency-Key':key}),
      ...headers
    },...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:response.status,body:await response.json(),cookie:response.headers.get('set-cookie'),replayed:response.headers.get('idempotency-replayed')};
  }
  async function login(username){
    const result=await req('/api/auth/login',{method:'POST',body:{username,password}});
    assert.equal(result.status,200);
    const cookie=result.cookie.split(';')[0];
    principals.set(cookie,username);
    return cookie;
  }
  const post=(route,body,cookie,key=`battery-test-${++nextKey}`,headers={})=>req(route,{method:'POST',body,cookie,key,headers});
  const get=(route,cookie)=>req(route,{cookie});
  try{await run({db,post,get,req,login});}
  finally{
    await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
    db.close();
    if(dir)fs.rmSync(dir,{recursive:true,force:true});
  }
}

const allocation={station_id:'STN-NCR-04',driver_id:'driver-one',trip_km:12,load:'standard',actor_role:'partner',actor_name:'forged-name'};
const stock=db=>db.prepare('SELECT id,station_id,bay_code,status FROM batteries ORDER BY id').all();
function ok(result){assert.equal(result.status,200,JSON.stringify(result.body));assert.equal(result.body.ok,true);return result.body.data;}
function denied(result,status,code){assert.equal(result.status,status,JSON.stringify(result.body));assert.equal(result.body.ok,false);if(code)assert.equal(result.body.error.code,code);}

test('Track 1 HTTP eligibility, explanation, idempotent issuance and authenticated driver privacy',async t=>withServer(t,async({db,post,get,req,login})=>{
  const partner=await login('partner-one'),driver=await login('driver-one'),other=await login('driver-two');
  denied(await get('/api/batteries/custody'),401,'AUTH_REQUIRED');
  denied(await post('/api/batteries/allocate',{...allocation,actor_role:'driver'},driver),403,'AUTH_FORBIDDEN');
  denied(await post('/api/batteries/allocate',{...allocation,actor_role:'ops'},partner),403,'AUTH_FORBIDDEN');
  denied(await post('/api/batteries/allocate',{...allocation,driver_id:'tech-one'},partner),403,'AUTH_FORBIDDEN');
  denied(await req('/api/batteries/allocate',{method:'POST',body:allocation,cookie:partner,key:'origin-test',sameOrigin:false}),403,'ORIGIN_DENIED');
  denied(await post('/api/batteries/allocate',allocation,partner,'actor-test',{'X-StationPulse-Actor':'driver-one'}),403,'AUTH_ACTOR_CHANGED');
  denied(await post('/api/batteries/allocate',allocation,partner,null),400,'IDEMPOTENCY_KEY_REQUIRED');
  denied(await post('/api/batteries/allocate',{...allocation,unexpected:true},partner),400,'VALIDATION_ERROR');
  denied(await post('/api/batteries/allocate?extra=true',allocation,partner),400,'INVALID_QUERY');
  const before=stock(db);
  const noMatch=ok(await post('/api/batteries/allocate',{...allocation,driver_id:'driver-two',trip_km:200,load:'heavy'},partner));
  assert.equal(noMatch.outcome,'NO_MATCH');assert.equal(noMatch.battery_id,null);
  assert.deepEqual(stock(db),before);
  const eventCount=verifyAuditChain(db).total_events;
  const parallel=await Promise.all([
    post('/api/batteries/allocate',allocation,partner,'issue-one'),
    post('/api/batteries/allocate',allocation,partner,'issue-one')
  ]);
  const first=parallel[0],replay=parallel[1],result=ok(first);
  ok(replay);
  assert.equal(result.outcome,'ALLOCATED');assert.equal(result.holder,'driver:driver-one');
  assert.ok(result.estimated_range_km>=12);
  assert.match(result.reason,/selected/i);
  assert.deepEqual(first.body,replay.body);
  assert.deepEqual(parallel.map(r=>r.replayed).sort(),['false','true']);
  assert.equal(verifyAuditChain(db).total_events,eventCount+1);
  assert.equal(db.prepare('SELECT status FROM batteries WHERE id=?').get(result.battery_id).status,'ISSUED');
  assert.equal(db.prepare("SELECT actor_name FROM audit_events WHERE event_type='BATTERY_ALLOCATED'").get().actor_name,'partner-one');
  denied(await post('/api/batteries/allocate',{...allocation,trip_km:15},partner,'issue-one'),409,'IDEMPOTENCY_CONFLICT');
  const already=ok(await post('/api/batteries/allocate',allocation,partner));
  assert.equal(already.outcome,'ALREADY_ASSIGNED');assert.equal(already.battery_id,result.battery_id);
  const self=ok(await get('/api/batteries/custody',driver));
  assert.deepEqual(self.batteries.map(b=>b.battery_id),[result.battery_id]);
  const stranger=ok(await get('/api/batteries/custody',other));
  assert.deepEqual(stranger,{batteries:[],cases:[],history:[],history_truncated:false});
  denied(await get('/api/batteries/custody?driver_id=driver-one',other),400,'INVALID_QUERY');
  denied(await get('/api/audit',other),403);
  assert.equal(verifyAuditChain(db).valid,true);assert.equal(verifyAuditHistory(db).valid,true);
  const audit=ok(await get('/api/audit/verify',partner));
  assert.equal(audit.custody_history.valid,true);
}));

test('Track 2 HTTP mismatch, evidence, exact respondent, scoped replay and human closure',async t=>withServer(t,async({db,post,get,login})=>{
  const partner=await login('partner-one'),ops=await login('ops-one'),driver=await login('driver-one'),other=await login('driver-two');
  const issued=ok(await post('/api/batteries/allocate',allocation,partner));
  const incorrectReturn={battery_id:issued.battery_id,from_holder:'driver:driver-two',to_holder:'station:STN-NCR-04',condition:'OK',respondent:'driver-one',note:'Synthetic custody mismatch',actor_role:'ops',actor_name:'forged-ops'};
  const opened=ok(await post('/api/batteries/handover',incorrectReturn,ops,'handover-mismatch'));
  assert.equal(opened.outcome,'CASE_OPENED');
  const caseId=opened.case_id??opened.case?.case_id;
  assert.ok(caseId);
  const beforeReplay=verifyAuditChain(db).total_events;
  const replay=await post('/api/batteries/handover',incorrectReturn,ops,'handover-mismatch');
  assert.deepEqual(ok(replay),opened);assert.equal(replay.replayed,'true');
  assert.equal(verifyAuditChain(db).total_events,beforeReplay);
  const self=ok(await get('/api/batteries/custody',driver));
  assert.equal(self.cases.length,1);assert.equal(self.cases[0].case_id,caseId);
  assert.equal(self.cases[0].respondent,'driver-one');assert.equal(self.batteries[0].status,'QUARANTINE');
  assert.doesNotMatch(JSON.stringify(self.cases),/driver:driver-two/);
  assert.equal(self.batteries[0].holder,'driver:driver-one');
  assert.deepEqual(ok(await get('/api/batteries/custody',other)),{batteries:[],cases:[],history:[],history_truncated:false});
  const route=`/api/batteries/cases/${caseId}`;
  denied(await post(route+'/close',{note:'Synthetic closure',resolution:'MISMATCH_CORRECTED',actor_role:'ops',actor_name:'ops-one'},ops),409,'CASE_REQUIREMENTS');
  denied(await post(route+'/evidence',{case_id:'case_different',note:'Wrong scope',actor_role:'partner',actor_name:'partner-one'},partner),400,'VALIDATION_ERROR');
  denied(await post(route+'/evidence',{note:'Unprivileged evidence',actor_role:'driver',actor_name:'driver-one'},driver),403,'AUTH_FORBIDDEN');
  const recorded=ok(await post(route+'/evidence',{note:'Synthetic receipt record',actor_role:'partner',actor_name:'forged-partner'},partner));
  assert.equal(recorded.outcome,'CASE_UPDATED');
  const responseBody={note:'Synthetic respondent statement',actor_role:'driver',actor_name:'driver-one'};
  denied(await post(route+'/respond',responseBody,other,'shared-response'),403,'AUTH_FORBIDDEN');
  const response=ok(await post(route+'/respond',responseBody,driver,'shared-response'));
  assert.equal(response.outcome,'CASE_UPDATED');assert.equal(response.case.response.actor_name,'driver-one');
  assert.doesNotMatch(JSON.stringify(response),/driver:driver-two/);
  const respondedCount=verifyAuditChain(db).total_events;
  const again=await post(route+'/respond',responseBody,driver,'shared-response');assert.equal(again.replayed,'true');assert.deepEqual(ok(again),response);
  denied(await post(route+'/respond',responseBody,other,'shared-response'),403,'AUTH_FORBIDDEN');
  assert.equal(verifyAuditChain(db).total_events,respondedCount);
  denied(await post(route+'/close',{note:'Synthetic closure',resolution:'MISMATCH_CORRECTED',actor_role:'partner',actor_name:'partner-one'},partner),403,'AUTH_FORBIDDEN');
  const closed=ok(await post(route+'/close',{note:'Synthetic custody case reviewed',resolution:'MISMATCH_CORRECTED',actor_role:'ops',actor_name:'forged-ops'},ops));
  assert.equal(closed.outcome,'CLOSED');assert.equal(closed.case.closed_by,'ops-one');
  assert.equal(db.prepare('SELECT status FROM batteries WHERE id=?').get(issued.battery_id).status,'QUARANTINE');
  const validReturn={...incorrectReturn,from_holder:'driver:driver-one',note:'Synthetic observed return'};
  const returned=ok(await post('/api/batteries/handover',validReturn,ops));
  assert.equal(returned.outcome,'RECORDED');assert.equal(db.prepare('SELECT status FROM batteries WHERE id=?').get(issued.battery_id).status,'QUARANTINE');
  assert.equal(verifyAuditChain(db).valid,true);assert.equal(verifyAuditHistory(db).valid,true);
}));

test('battery routes fail closed before replay if a hash-valid custody event is semantically invalid',async t=>withServer(t,async({db,post,get})=>{
  const actor={...allocation,actor_role:'partner',actor_name:'demo-partner'};
  const first=ok(await post('/api/batteries/allocate',actor,undefined,'before-forgery'));
  assert.equal(first.outcome,'ALLOCATED');
  appendAuditEvent(db,{eventType:'BATTERY_HANDOVER',actorRole:'ops',actorName:'demo-ops',payload:{version:1,battery_id:first.battery_id}});
  assert.equal(verifyAuditChain(db).valid,true);assert.equal(verifyAuditHistory(db).valid,true);
  const audit=ok(await get('/api/audit/verify'));
  assert.equal(audit.hash_valid,true);assert.equal(audit.semantic_history.valid,true);assert.equal(audit.custody_history.valid,false);assert.equal(audit.valid,false);
  denied(await get('/api/ready'),503,'NOT_READY');
  const n=verifyAuditChain(db).total_events,before=stock(db);
  denied(await get('/api/batteries/custody'),409,'AUDIT_CHAIN_INVALID');
  denied(await post('/api/batteries/allocate',actor,undefined,'before-forgery'),409,'AUDIT_CHAIN_INVALID');
  denied(await post('/api/batteries/allocate',{...actor,driver_id:'driver-two'}),409,'AUDIT_CHAIN_INVALID');
  assert.equal(verifyAuditChain(db).total_events,n);assert.deepEqual(stock(db),before);
},{organization:false}));
