import assert from 'node:assert/strict';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { CONFIG } from '../src/config.js';
import { initDatabase, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/server/app.js';
import { createApiMutationStore } from '../src/server/routes.js';
import { createLocalHttpServer, createRateLimiter } from '../src/server/perimeter.js';

CONFIG.LLM_PROVIDER='none';
CONFIG.DEMO_MODE=true;
CONFIG.OPENAI_API_KEY='';
CONFIG.GEMINI_API_KEY='';
const LOGICAL_ATTEMPTS=40000, HTTP_ATTEMPTS=256, HTTP_WORKERS=24, LOGICAL_BATCH=128;

function increment(map,key){map[key]=(map[key]||0)+1;}
function round(n){return Number(n.toFixed(3));}
function quantile(values,p){const sorted=[...values].sort((a,b)=>a-b);return sorted.length?round(sorted[Math.ceil(p*sorted.length)-1]):null;}
function rateModel(){
  const limiter=createRateLimiter({now:()=>0});let admitted=0,rejected=0;
  for(let i=0;i<LOGICAL_ATTEMPTS;i++){if(limiter('POST').allowed)admitted++;else rejected++;}
  assert.equal(admitted+rejected,LOGICAL_ATTEMPTS);
  assert.equal(admitted,30);
  return {description:'virtual same-minute admission decisions, not sockets or users served',attempts:LOGICAL_ATTEMPTS,admitted,rejected};
}
async function mutationModel(distinct){
  const store=createApiMutationStore();
  let executions=0,replays=0,success=0,settled=0,outstanding=0,peakOutstanding=0;
  const rejected={};let release;
  const barrier=new Promise(resolve=>{release=resolve;});
  const baseline=process.memoryUsage().heapUsed;let peakHeap=baseline;
  const operation=async()=>{executions++;await barrier;return {statusCode:201,payload:{ok:true,data:{fixture:true}}};};
  const started=performance.now();
  for(let i=0;i<LOGICAL_ATTEMPTS;i++){
    outstanding++;peakOutstanding=Math.max(peakOutstanding,outstanding);
    void store.execute(distinct?`fixture-${i}`:'fixture-shared','synthetic-fingerprint',operation)
      .then(result=>{if(result.reply.statusCode===201){success++;if(result.replayed)replays++;}else increment(rejected,`http_${result.reply.statusCode}`);})
      .catch(error=>increment(rejected,error.code||'unknown'))
      .finally(()=>{outstanding--;settled++;});
    if((i+1)%LOGICAL_BATCH===0){await yieldTurn();peakHeap=Math.max(peakHeap,process.memoryUsage().heapUsed);}
  }
  await yieldTurn();
  const pendingBeforeRelease=outstanding;
  const storeBeforeRelease=typeof store.snapshot==='function'?store.snapshot():typeof store.stats==='function'?store.stats():null;
  release();
  const deadline=performance.now()+5000;
  while(settled<LOGICAL_ATTEMPTS&&performance.now()<deadline)await yieldTurn();
  assert.equal(settled,LOGICAL_ATTEMPTS,'every logical attempt settles');
  if(!distinct)assert.equal(executions,1,'same idempotency key executes once');
  if(storeBeforeRelease){
    assert.equal(pendingBeforeRelease,distinct?16:17,'held-operation capacity is bounded');
    assert.equal(rejected.MUTATION_BUSY,LOGICAL_ATTEMPTS-pendingBeforeRelease);
    assert.ok(storeBeforeRelease.peak_reserved_bytes<=8*1024*1024);
  }
  assert.equal(success+Object.values(rejected).reduce((a,b)=>a+b,0),LOGICAL_ATTEMPTS);
  return {description:'in-process synthetic held mutation; burst input batched, no HTTP network',keyPattern:distinct?'distinct':'same',attempts:LOGICAL_ATTEMPTS,executions,success,replays,rejected,pendingBeforeRelease,peakDriverOutstanding:peakOutstanding,processHeapGrowthMiB:round(Math.max(0,peakHeap-baseline)/1048576),elapsedMs:round(performance.now()-started),storeBeforeRelease};
}

async function httpBurst(){
  const db=initDatabase(':memory:');seedDatabase(db);
  const app=createApp({db,logger:()=>{}});
  const server=createLocalHttpServer(app);
  const agent=new http.Agent({keepAlive:true,maxSockets:HTTP_WORKERS});
  const beforeRows=db.prepare('SELECT count(*) n FROM telemetry_snapshots').get().n;
  const beforeEvents=verifyAuditChain(db).total_events;
  const outcomes={},errors={},latencies=[],latenciesByStatus={};let next=0,inFlight=0,peak=0,replayed=0;
  const body=JSON.stringify({station_id:'STN-NCR-05',bay_id:'B1',preset:'HEALTHY'});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;
  function request(){return new Promise(resolve=>{
    const start=performance.now();let done=false;
    const finish=(status,code,wasReplayed=false)=>{if(done)return;done=true;const latency=performance.now()-start;latencies.push(latency);(latenciesByStatus[status]??=[]).push(latency);increment(outcomes,status);if(code)increment(errors,code);if(wasReplayed)replayed++;resolve();};
    const req=http.request({hostname:'127.0.0.1',port,path:'/api/simulate/telemetry',method:'POST',agent,headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body),'Idempotency-Key':'fixture-capacity-shared'}},res=>{
      const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>{let code;try{code=JSON.parse(Buffer.concat(chunks)).error?.code;}catch{code='non_json';}finish(String(res.statusCode),code,res.headers['idempotency-replayed']==='true');});res.on('error',e=>finish('transport_error',e.code||'read_error'));
    });
    req.setTimeout(5000,()=>req.destroy(new Error('benchmark timeout')));req.on('error',e=>finish('transport_error',e.code||'write_error'));req.end(body);
  });}
  const start=performance.now();
  try{
    await Promise.all(Array.from({length:HTTP_WORKERS},async()=>{while(next<HTTP_ATTEMPTS){next++;inFlight++;peak=Math.max(peak,inFlight);await request();inFlight--;}}));
    const deltaRows=db.prepare('SELECT count(*) n FROM telemetry_snapshots').get().n-beforeRows;
    const audit=verifyAuditChain(db),history=verifyAuditHistory(db);
    assert.equal(deltaRows,1,'same keyed HTTP mutation commits once');assert.equal(audit.total_events-beforeEvents,1);assert.equal(audit.valid,true);assert.equal(history.valid,true);
    assert.equal(Object.values(outcomes).reduce((a,b)=>a+b,0),HTTP_ATTEMPTS);
    assert.ok(Object.keys(outcomes).every(code=>['201','429','503'].includes(code)),'unexpected HTTP outcome');
    assert.ok(Object.keys(errors).every(code=>['RATE_LIMITED','API_BUSY','MUTATION_BUSY','IDEMPOTENCY_CAPACITY'].includes(code)),'unexpected rejection code');
    assert.equal(replayed+1,outcomes['201']);
    assert.ok(outcomes['201']<=30);
    const capacity=typeof app.capacitySnapshot==='function'?app.capacitySnapshot():null;
    if(capacity){assert.equal(capacity.admission.active_total,0);assert.ok(capacity.admission.peak_active<=16);assert.equal(capacity.mutations.active,0);assert.ok(capacity.mutations.peak_reserved_bytes<=8*1024*1024);}
    return {description:'actual local HTTP requests using bounded worker pool; no remote users',attempts:HTTP_ATTEMPTS,workerCap:HTTP_WORKERS,peakInFlight:peak,outcomes,errorCodes:errors,replayed,committedMutations:deltaRows,auditEventsAdded:audit.total_events-beforeEvents,auditValid:audit.valid&&history.valid,serverCapacity:capacity,p50Ms:quantile(latencies,.5),p95Ms:quantile(latencies,.95),p95ByStatusMs:Object.fromEntries(Object.entries(latenciesByStatus).map(([status,values])=>[status,quantile(values,.95)])),elapsedMs:round(performance.now()-start)};
  }finally{agent.destroy();server.closeAllConnections();await new Promise(r=>server.close(r));db.close();}
}

const result={environment:{node:process.version,platform:process.platform,arch:process.arch},rateModel:rateModel(),sameKeyModel:await mutationModel(false),distinctKeyModel:await mutationModel(true),httpBurst:await httpBurst(),limits:'Models evaluate 40,000 logical attempts independently; the HTTP run uses 256 requests and at most 24 in flight. Not proof of a production 40,000-user service.'};
console.log(JSON.stringify(result,null,2));
