import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../src/server/app.js';
import { createApiMutationStore, handleApiRequest, MAX_BODY_BYTES } from '../src/server/routes.js';
import { initDatabase, verifyAuditChain } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { CONFIG } from '../src/config.js';
CONFIG.DEMO_MODE = true;

function memoryDb(){
  const db=initDatabase(':memory:');
  seedDatabase(db);
  return db;
}
async function fixture(t,{routeOnly=false,rotateGeneration}={}){
  const db=memoryDb();
  const store=createApiMutationStore();
  const listener=routeOnly?(req,res)=>handleApiRequest(req,res,{db,url:new URL(req.url,'http://127.0.0.1'),rotateGeneration,idempotencyStore:store}):createApp({db});
  const server=http.createServer(listener);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));db.close();});
  return {db,base:'http://127.0.0.1:'+server.address().port};
}
async function request(base,path,body,headers={}){
  const response=await fetch(base+path,body===undefined?{headers}:{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  return {status:response.status,body:await response.json(),headers:response.headers};
}
async function raw(base,path,buffer,headers,{headersOnly=false}={}){
  return new Promise((resolve,reject)=>{
    const req=http.request(base+path,{method:'POST',headers},res=>{
      const parts=[];
      res.on('data',chunk=>parts.push(chunk));
      res.on('end',()=>{try{resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(parts)),headers:res.headers});}catch(error){reject(error);}finally{if(headersOnly)req.destroy();}});
    });
    req.on('error',reject);
    if(headersOnly)req.flushHeaders();else req.end(buffer);
  });
}
const telemetry=()=>({station_id:'STN-NCR-05',preset:'HEALTHY'});
const mutationPath='/api/simulate/telemetry';
const telemetryCount=db=>db.prepare('SELECT count(*) n FROM telemetry_snapshots').get().n;
const auditCount=db=>db.prepare('SELECT count(*) n FROM audit_events').get().n;

test('body boundary allows exactly 1 MiB, rejects declared and chunked 1 MiB+1 with actual JSON 413',async t=>{
  const {db,base}=await fixture(t);
  const before=telemetryCount(db);
  const valid=Buffer.from(JSON.stringify(telemetry()));
  const exact=Buffer.concat([valid,Buffer.alloc(MAX_BODY_BYTES-valid.length,0x20)]);
  const exactResponse=await raw(base,mutationPath,exact,{'Content-Type':'application/json','Content-Length':String(exact.length)});
  assert.equal(exactResponse.status,201);
  assert.equal(telemetryCount(db),before+1);
  const over=Buffer.concat([exact,Buffer.from(' ')]);
  const declared=await raw(base,mutationPath,over,{'Content-Type':'application/json','Content-Length':String(over.length)},{headersOnly:true});
  assert.equal(declared.status,413);
  assert.equal(declared.body.error.code,'PAYLOAD_TOO_LARGE');
  const chunked=await raw(base,mutationPath,over,{'Content-Type':'application/json','Transfer-Encoding':'chunked'});
  assert.equal(chunked.status,413);
  assert.equal(chunked.body.error.code,'PAYLOAD_TOO_LARGE');
  assert.match(chunked.headers['content-type'],/application\/json/);
  assert.ok(chunked.headers['x-request-id']);
  assert.equal(telemetryCount(db),before+1);
});
test('strict media, UTF-8, object, depth, forbidden keys and schema errors are redacted',async t=>{
  const {db,base}=await fixture(t);
  const before=telemetryCount(db),marker='FIXTURE_PRIVATE_BODY';
  const body=Buffer.from(JSON.stringify(telemetry()));
  for(const headers of [
    {'Content-Type':'text/plain'},
    {'Content-Type':'application/json; charset=utf-16'},
    {'Content-Type':'application/json','Content-Encoding':'gzip'}
  ]){
    const r=await raw(base,mutationPath,body,headers);
    assert.equal(r.status,415);
    assert.equal(r.body.ok,false);
  }
  const malformedUtf8=Buffer.concat([Buffer.from('{"x":"'),Buffer.from([0xc3,0x28]),Buffer.from('"}')]);
  const malformedBodies=[
    Buffer.from('{"'+marker),
    malformedUtf8,
    Buffer.from('null'),
    Buffer.from('[]'),
    Buffer.from('{"nest":{"constructor":"'+marker+'"}}'),
    Buffer.from('{"station_id":"STN-NCR-05","other":1e309}'),
    Buffer.from('{"x":'+ '['.repeat(35)+'0'+']'.repeat(35)+'}')
  ];
  for(const input of malformedBodies){
    const r=await raw(base,mutationPath,input,{'Content-Type':'application/json'});
    assert.equal(r.status,400);
    assert.equal(JSON.stringify(r.body).includes(marker),false);
  }
  const invalid=await request(base,mutationPath,{...telemetry(),preset:marker});
  assert.equal(invalid.status,400);
  assert.equal(invalid.body.error.code,'VALIDATION_ERROR');
  assert.equal(JSON.stringify(invalid.body).includes(marker),false);
  assert.equal(telemetryCount(db),before);
});
test('readiness fails on semantic audit mismatch while health remains a liveness endpoint; all mutations fail closed',async t=>{
  const {db,base}=await fixture(t);
  const good=await request(base,'/api/ready');
  assert.equal(good.status,200);
  assert.equal(good.body.data.status,'ready');
  const count=telemetryCount(db);
  db.prepare("UPDATE incidents SET state='VERIFYING' WHERE id='inc_seed_1001'").run();
  assert.equal(verifyAuditChain(db).valid,true);
  const ready=await request(base,'/api/ready');
  assert.equal(ready.status,503);
  assert.equal(ready.body.error.code,'NOT_READY');
  const live=await request(base,'/api/health');
  assert.equal(live.status,200);
  assert.equal(live.body.data.status,'ok');
  assert.equal(live.body.data.audit_chain.valid,false);
  assert.equal((await request(base,mutationPath,telemetry())).body.error.code,'AUDIT_CHAIN_INVALID');
  assert.equal((await request(base,'/api/incidents/INC-1003/close',{actor_role:'ops',actor_name:'Synthetic operator'})).body.error.code,'AUDIT_CHAIN_INVALID');
  assert.equal(telemetryCount(db),count);
});
test('same idempotency key shares one mutation and ordered JSON replay; conflicting request gets 409',async t=>{
  const {db,base}=await fixture(t);
  const before=telemetryCount(db),beforeAudit=auditCount(db),headers={'Idempotency-Key':'fixture-request-001'};
  const [a,b]=await Promise.all([request(base,mutationPath,telemetry(),headers),request(base,mutationPath,{preset:'HEALTHY',station_id:'STN-NCR-05'},headers)]);
  assert.equal(a.status,201);
  assert.equal(b.status,201);
  assert.deepEqual(a.body,b.body);
  assert.deepEqual(new Set([a.headers.get('idempotency-replayed'),b.headers.get('idempotency-replayed')]),new Set(['false','true']));
  assert.notEqual(a.headers.get('x-request-id'),b.headers.get('x-request-id'));
  assert.equal(telemetryCount(db),before+1);
  assert.equal(auditCount(db),beforeAudit+1);
  const conflict=await request(base,mutationPath,{...telemetry(),preset:'STALE'},headers);
  assert.equal(conflict.status,409);
  assert.equal(conflict.body.error.code,'IDEMPOTENCY_CONFLICT');
  const other=await request(base,'/api/demo/reset',{actor_role:'ops',confirmation:'CREATE_NEW_SIMULATION'},headers);
  assert.equal(other.status,409);
  assert.equal(other.body.error.code,'IDEMPOTENCY_CONFLICT');
  assert.equal(telemetryCount(db),before+1);
  assert.equal((await request(base,mutationPath,telemetry(),{'Idempotency-Key':'bad key'})).body.error.code,'IDEMPOTENCY_KEY_INVALID');
});
test('closure denial replay produces one audit event; only safe deterministic closure details are exposed',async t=>{
  const {db,base}=await fixture(t);
  const path='/api/incidents/INC-1003/close';
  const body={actor_role:'ops',actor_name:'Synthetic operator',note:'Premature closure fixture'};
  const headers={'Idempotency-Key':'fixture-closure-001'};
  const before=auditCount(db);
  const a=await request(base,path,body,headers);
  const b=await request(base,path,body,headers);
  assert.equal(a.status,409);
  assert.equal(a.body.error.code,'CLOSURE_GATE_BLOCKED');
  assert.deepEqual(a.body,b.body);
  assert.equal(b.headers.get('idempotency-replayed'),'true');
  assert.equal(auditCount(db),before+1);
  const gate=a.body.error.details.gate;
  assert.equal(gate.allowed,false);
  assert.equal(Object.keys(gate.checks).length,7);
  assert.equal(gate.latest_check,undefined);
  assert.equal(gate.latest_confirmation,undefined);
});
test('bounded store supports active joins without executing again, conflict, capacity, TTL, oversized reply tombstone',async()=>{
  let now=0,executed=0,release;
  const store=createApiMutationStore({now:()=>now});
  const barrier=new Promise(resolve=>{release=resolve;});
  const hold=async()=>{executed++;await barrier;return {statusCode:201,payload:{ok:true,data:executed}};};
  const pending=Array.from({length:16},(_,i)=>store.execute('key-'+i,'hash',hold));
  const joined=store.execute('key-0','hash',hold);
  await assert.rejects(store.execute('key-0','different',hold),err=>err.statusCode===409);
  await assert.rejects(store.execute('key-16','hash',hold),err=>err.statusCode===429);
  release();
  await Promise.all(pending);
  assert.equal((await joined).replayed,true);
  assert.equal(executed,16);
  const op=async()=>({statusCode:201,payload:{ok:true,data:++executed}});
  for(let i=16;i<256;i++) await store.execute('key-'+i,'hash',op);
  await assert.rejects(store.execute('key-256','hash',op),err=>err.code==='IDEMPOTENCY_CAPACITY');
  now=300000;
  const renewed=await store.execute('key-0','different',op);
  assert.equal(renewed.replayed,false);
  assert.equal(executed,257);
  let largeCalls=0;
  const oversized=async()=>{largeCalls++;return {statusCode:201,payload:{ok:true,data:'x'.repeat(600000)}};};
  const first=await store.execute('too-large','hash',oversized);
  const replay=await store.execute('too-large','hash',oversized);
  assert.equal(first.reply.statusCode,503);
  assert.equal(JSON.parse(first.reply.body).error.code,'IDEMPOTENCY_RESULT_UNAVAILABLE');
  assert.deepEqual(first.reply,replay.reply);
  assert.equal(largeCalls,1);
});
test('reset only accepts exact explicit simulated Ops confirmation; same keyed reset is not repeated',async t=>{
  let rotated=0;
  const {base,db}=await fixture(t,{routeOnly:true,rotateGeneration:()=>({generation_id:'fixture-'+(++rotated),history_preserved:true,mode:'simulation'})});
  const before=verifyAuditChain(db).head_hash;
  for(const body of [{},{actor_role:'partner',confirmation:'CREATE_NEW_SIMULATION'},{actor_role:'ops',confirmation:'CREATE_NEW_SIMULATION',force:true}]){
    const r=await request(base,'/api/demo/reset',body);
    assert.equal(r.status,409);
    assert.equal(r.body.error.code,'RESET_REQUIRES_NEW_GENERATION');
  }
  assert.equal(rotated,0);
  const body={actor_role:'ops',confirmation:'CREATE_NEW_SIMULATION'},headers={'Idempotency-Key':'fixture-reset-001'};
  const a=await request(base,'/api/demo/reset',body,headers);
  const b=await request(base,'/api/demo/reset',body,headers);
  assert.equal(a.status,200);
  assert.deepEqual(a.body,b.body);
  assert.equal(rotated,1);
  assert.equal(verifyAuditChain(db).head_hash,before);
});
test('invalid query and nonexistent path return stable errors without reflecting request text',async t=>{
  const {base}=await fixture(t);
  const marker='FIXTURE_PRIVATE_PATH';
  for(const path of [
    '/api/audit?limit=1.5',
    '/api/audit?limit=1&limit=2',
    '/api/incidents?state='+marker,
    '/api/stations/STN-NCR-01/alternatives?min_charged_batteries=21'
  ]){
    const r=await request(base,path);
    assert.equal(r.status,400);
    assert.equal(r.body.error.code,'INVALID_QUERY');
    assert.equal(JSON.stringify(r.body).includes(marker),false);
  }
  const unknown=await request(base,'/api/incidents/'+marker);
  assert.equal(unknown.status,404);
  assert.equal(unknown.body.error.code,'INCIDENT_NOT_FOUND');
  assert.equal(JSON.stringify(unknown.body).includes(marker),false);
});

test('shared store never replays an old non-reset key into a new generation; reset replay remains stable',async t=>{
  const old=memoryDb(),next=memoryDb();
  let current=old,rotated=0;
  const store=createApiMutationStore();
  const server=http.createServer((req,res)=>handleApiRequest(req,res,{
    db:current,
    url:new URL(req.url,'http://127.0.0.1'),
    idempotencyStore:store,
    rotateGeneration:()=>{
      rotated++;current=next;
      return {generation_id:'fixture-next',history_preserved:true,mode:'simulation'};
    }
  }));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));old.close();next.close();});
  const base='http://127.0.0.1:'+server.address().port;
  const oldCount=telemetryCount(old),nextCount=telemetryCount(next);
  const key={'Idempotency-Key':'fixture-original-mutation'};
  assert.equal((await request(base,mutationPath,telemetry(),key)).status,201);
  assert.equal(telemetryCount(old),oldCount+1);
  const reset={actor_role:'ops',confirmation:'CREATE_NEW_SIMULATION'},resetKey={'Idempotency-Key':'fixture-generation-reset'};
  const a=await request(base,'/api/demo/reset',reset,resetKey);
  const b=await request(base,'/api/demo/reset',reset,resetKey);
  assert.deepEqual(a.body,b.body);
  assert.equal(rotated,1);
  const reused=await request(base,mutationPath,telemetry(),key);
  assert.equal(reused.status,409);
  assert.equal(reused.body.error.code,'IDEMPOTENCY_CONFLICT');
  assert.equal(telemetryCount(next),nextCount);
  assert.equal((await request(base,mutationPath,telemetry(),{'Idempotency-Key':'fixture-new-mutation'})).status,201);
  assert.equal(telemetryCount(next),nextCount+1);
});
