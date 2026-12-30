import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { createApp } from '../src/server/app.js';
import { createApiAdmission, createRateLimiter, createLocalHttpServer, HTTP_LIMITS } from '../src/server/perimeter.js';
import { createApiMutationStore, encodeBoundedJson, readJsonBody, sendJson, MAX_RESPONSE_BYTES } from '../src/server/routes.js';
import { initDatabase } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';

const waitFor = async predicate => {
  for (let i=0; i<200; i++) {
    if (predicate()) return;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  assert.fail('Expected bounded admission state was not reached');
};

const listen = async (t, server) => {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));});
  return `http://127.0.0.1:${server.address().port}`;
};

test('a logical burst of 40,000 distinct writes has bounded rate and active admission',()=>{
  const rate=createRateLimiter({now:()=>0}), admission=createApiAdmission();
  const releases=[];
  let throttled=0,busy=0;
  for(let i=0;i<40000;i++) {
    if(!rate('POST').allowed){throttled++;continue;}
    const release=admission.acquire('POST');
    if(!release){busy++;continue;}
    releases.push(release);
  }
  assert.equal(releases.length,HTTP_LIMITS.activeApiWrites);
  assert.equal(throttled,40000-HTTP_LIMITS.writePerMinute);
  assert.equal(busy,HTTP_LIMITS.writePerMinute-HTTP_LIMITS.activeApiWrites);
  const reads=Array.from({length:HTTP_LIMITS.activeApiRequests-HTTP_LIMITS.activeApiWrites},()=>admission.acquire('GET'));
  assert.ok(reads.every(Boolean));
  assert.equal(admission.acquire('GET'),null);
  assert.equal(admission.snapshot().peak_active,HTTP_LIMITS.activeApiRequests);
  for(const release of [...releases,...reads]){release();release();}
  assert.equal(admission.snapshot().active_total,0);
  assert.deepEqual(rate.snapshot(),{read_window:0,write_window:30,admitted:30,rejected:39970});
});

test('a logical 40,000 same-key burst retains at most 16 waiters and executes once',async()=>{
  const store=createApiMutationStore();
  let release, executions=0;
  const barrier=new Promise(resolve=>{release=resolve;});
  const operation=async()=>{executions++;await barrier;return {statusCode:201,payload:{ok:true,data:{created:executions}}};};
  const leader=store.execute('same-action','same-fingerprint',operation);
  const joins=Array.from({length:16},()=>store.execute('same-action','same-fingerprint',operation));
  let denied=0;
  for(let offset=17;offset<40000;offset+=64) {
    const attempts=Array.from({length:Math.min(64,40000-offset)},()=>store.execute('same-action','same-fingerprint',operation));
    const settled=await Promise.allSettled(attempts);
    for(const outcome of settled){assert.equal(outcome.status,'rejected');assert.equal(outcome.reason.code,'MUTATION_BUSY');denied++;}
  }
  assert.equal(denied,39983);
  assert.equal(store.snapshot().peak_joining,16);
  assert.equal(store.snapshot().entries,1);
  assert.equal(store.snapshot().peak_active,1);
  release();
  const first=await leader;
  for(const result of await Promise.all(joins)){assert.equal(result.replayed,true);assert.deepEqual(result.reply,first.reply);}
  assert.equal(executions,1);
  const replay=await store.execute('same-action','same-fingerprint',operation);
  assert.equal(replay.replayed,true);
  assert.ok(Object.isFrozen(replay.reply));
  assert.equal(store.snapshot().joining,0);
  assert.equal(store.snapshot().active,0);
  assert.equal(store.snapshot().executed,1);
});

test('actual loopback slow writes preserve health capacity and release slots on disconnect',async t=>{
  const db=initDatabase(':memory:');seedDatabase(db);t.after(()=>db.close());
  const app=createApp({db,logger:()=>{}});
  const server=createLocalHttpServer(app);
  const base=await listen(t,server);
  const held=[];
  try {
    for(let i=0;i<HTTP_LIMITS.activeApiWrites;i++) {
      const req=http.request(base+'/api/incidents',{method:'POST',headers:{'Content-Type':'application/json','Content-Length':'1000'},agent:false});
      req.on('error',()=>{}); req.flushHeaders();held.push(req);
    }
    await waitFor(()=>app.capacitySnapshot().admission.active_writes===HTTP_LIMITS.activeApiWrites);
    const busy=await fetch(base+'/api/incidents',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
    assert.equal(busy.status,503);
    assert.equal((await busy.json()).error.code,'API_BUSY');
    assert.equal(busy.headers.get('retry-after'),'1');
    const health=await fetch(base+'/api/health');assert.equal(health.status,200);await health.json();
    assert.equal(app.capacitySnapshot().admission.active_writes,HTTP_LIMITS.activeApiWrites);
  } finally { for(const req of held)req.destroy(); }
  await waitFor(()=>app.capacitySnapshot().admission.active_total===0);
  const ready=await fetch(base+'/api/ready');assert.equal(ready.status,200);await ready.json();
  assert.equal(app.capacitySnapshot().admission.rejected,1);
});

test('bounded JSON encoding preserves JSON semantics and enforces UTF-8 byte limits',()=>{
  const data={a:'line\n"β🙂',b:[undefined,null,NaN,Infinity,false,0],c:{a:undefined,z:'last'},d:new Date(0)};
  const text=JSON.stringify(data);
  assert.equal(encodeBoundedJson(data,Buffer.byteLength(text)),text);
  assert.throws(()=>encodeBoundedJson(data,Buffer.byteLength(text)-1),err=>err.code==='RESPONSE_TOO_LARGE');
  let inspected=0;
  const oversized=Array.from({length:1000},()=>({get data(){inspected++;return 'x'.repeat(128);}}));
  assert.throws(()=>encodeBoundedJson(oversized,200),err=>err.code==='RESPONSE_TOO_LARGE');
  assert.ok(inspected<10);
});

test('oversized response and mutation receipt return explicit unavailable outcomes, keyed result replays',async t=>{
  const base=await listen(t,http.createServer((_req,res)=>sendJson(res,200,{ok:true,data:'x'.repeat(MAX_RESPONSE_BYTES)})));
  const response=await fetch(base);
  assert.equal(response.status,503);
  assert.equal((await response.json()).error.code,'RESPONSE_TOO_LARGE');
  const store=createApiMutationStore();
  let executions=0;
  const operation=async()=>({statusCode:201,payload:{ok:true,data:{id:++executions,text:'x'.repeat(MAX_RESPONSE_BYTES)}}});
  const unkeyed=await store.execute(null,null,operation);
  assert.equal(unkeyed.reply.statusCode,503);
  assert.equal(JSON.parse(unkeyed.reply.body).error.code,'MUTATION_RESULT_UNAVAILABLE');
  const first=await store.execute('large-key','hash',operation);
  const again=await store.execute('large-key','hash',operation);
  assert.equal(first.reply.statusCode,503);
  assert.equal(JSON.parse(first.reply.body).error.code,'IDEMPOTENCY_RESULT_UNAVAILABLE');
  assert.equal(again.replayed,true);
  assert.deepEqual(again.reply,first.reply);
  assert.equal(executions,2);
});

test('bounded body buffer accepts thousands of tiny chunks without changing decoded payload',async()=>{
  const req=new PassThrough();req.headers={'content-type':'application/json'};
  const parsing=readJsonBody(req);
  req.write('{"task":"');
  for(let i=0;i<10000;i++)req.write('a');
  req.end('"}');
  assert.deepEqual(await parsing,{task:'a'.repeat(10000)});
});
