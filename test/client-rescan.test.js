import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../public/js/api.js';
import { isAuditValid, stationStatusBadge, renderStationBayTiles } from '../public/js/components.js';
import { renderTechView } from '../public/js/views/tech.js';
import { renderOpsView } from '../public/js/views/ops.js';

const response = (data,status=200,code='INTERNAL_ERROR',headers={}) => new Response(JSON.stringify(status < 400 ? {ok:true,data} : {ok:false,error:{code,message:'Synthetic failure'}}),{status,headers:{'Content-Type':'application/json',...headers}});
const goodChain = {valid:true,hash_valid:true,semantic_history:{valid:true},total_events:1};
const nextTick = () => new Promise(resolve=>setTimeout(resolve,0));

function mockFetch(t,handler){t.mock.method(globalThis,'fetch',handler);}

test('opaque server errors retain the write lease and replayed errors require inspection',async t=>{
  const keys=[];
  mockFetch(t,async (_path,opts)=>{keys.push(opts.headers['Idempotency-Key']);if(keys.length===1)return response(null,500);return response(null,500,'INTERNAL_ERROR',{'Idempotency-Replayed':'true'});});
  const action=()=>api.closeIncident('FIXTURE_SERVER_ERROR',{actor_role:'ops'});
  await assert.rejects(action(),error=>error.code==='INTERNAL_ERROR');
  await assert.rejects(action(),error=>error.code==='INTERNAL_ERROR');
  await assert.rejects(action(),error=>error.code==='WRITE_OUTCOME_UNCERTAIN');
  assert.equal(keys.length,2);
  assert.equal(keys[0],keys[1]);
});

test('generation conflict and malformed successful envelope never mint a new key after ambiguity',async t=>{
  const keys=[];
  mockFetch(t,async (_path,opts)=>{keys.push(opts.headers['Idempotency-Key']);if(keys.length===1)return new Response(JSON.stringify({ok:false,error:{code:'FIXTURE'}}),{status:200});return response(null,409,'IDEMPOTENCY_CONFLICT');});
  const action=()=>api.closeIncident('FIXTURE_GENERATION_CONFLICT',{actor_role:'ops'});
  await assert.rejects(action(),error=>error.code==='INVALID_RESPONSE');
  await assert.rejects(action(),error=>error.code==='IDEMPOTENCY_CONFLICT');
  await assert.rejects(action(),error=>error.code==='WRITE_OUTCOME_UNCERTAIN');
  assert.equal(keys.length,2);
  assert.equal(keys[0],keys[1]);
});

test('expired or clock-reversed uncertain write fails closed without another send',async t=>{
  const base=Date.now();let clock=base,calls=0;
  t.mock.method(Date,'now',()=>clock);
  mockFetch(t,async()=>{calls++;throw Error('Synthetic disconnected request');});
  const expired=()=>api.closeIncident('FIXTURE_EXPIRY',{actor_role:'ops'});
  await assert.rejects(expired(),error=>error.code==='NETWORK_ERROR');
  clock=base+4*60*1000;
  await assert.rejects(expired(),error=>error.code==='WRITE_OUTCOME_UNCERTAIN');
  const reversed=()=>api.closeIncident('FIXTURE_CLOCK_REVERSED',{actor_role:'ops'});
  await assert.rejects(reversed(),error=>error.code==='NETWORK_ERROR');
  clock=base-1000;
  await assert.rejects(reversed(),error=>error.code==='WRITE_OUTCOME_UNCERTAIN');
  assert.equal(calls,2);
});

test('identical reads coalesce, but post-write reads never join earlier snapshots',async t=>{
  const resolvers=[];let calls=0;
  mockFetch(t,(_path,opts)=>{calls++;if(opts.method==='POST')return Promise.resolve(response({saved:true}));return new Promise(resolve=>resolvers.push(resolve));});
  const before=api.getDashboard();
  assert.equal(api.getDashboard(),before);
  await api.submitInfo('FIXTURE_READ_EPOCH',{actor_role:'partner'});
  const after=api.getDashboard();
  assert.notEqual(after,before);
  assert.equal(calls,3);
  resolvers[0](response({revision:1}));resolvers[1](response({revision:2}));
  assert.equal((await before).revision,1);assert.equal((await after).revision,2);
});

test('distinct browser reads have bounded in-flight admission',async t=>{
  const resolvers=[];
  mockFetch(t,()=>new Promise(resolve=>resolvers.push(resolve)));
  const pending=Array.from({length:12},(_,index)=>api.getIncident('FIXTURE_READ_'+index));
  await assert.rejects(api.getIncident('FIXTURE_READ_OVERFLOW'),error=>error.code==='READ_QUEUE_LIMIT');
  assert.equal(resolvers.length,12);
  resolvers.forEach(resolve=>resolve(response({})));await Promise.all(pending);
});

test('missing or partial audit and station status never appear as healthy',()=>{
  assert.equal(isAuditValid(goodChain),true);
  assert.equal(isAuditValid({valid:true}),false);
  assert.equal(isAuditValid({...goodChain,hash_valid:false}),false);
  assert.equal(isAuditValid({...goodChain,semantic_history:{valid:false}}),false);
  assert.match(stationStatusBadge(undefined),/UNKNOWN/);
  assert.doesNotMatch(stationStatusBadge(undefined),/emerald/);
  assert.match(renderStationBayTiles([{bay_code:'B1'}]),/UNKNOWN/);
  assert.doesNotMatch(renderStationBayTiles([{bay_code:'B1'}]),/AVAILABLE|>OK</);
});

const stubRoot=()=>({innerHTML:'',classList:{add(){},remove(){}},querySelector(){return null;},querySelectorAll(){return[];}});
const ctx=()=>({isCurrent:()=>true,lastRole:'tech',openIncident(){},navigateRole(){},updateAuditBadge(){}});
const incident=index=>({id:'synthetic_'+index,code:'CASE_'+index,title:'Synthetic fixture',state:'ESCALATED',severity:'HIGH',station_id:'STATION',affected_bay_ids:['B1']});
const bundle=inc=>({incident:inc,station:{name:'Synthetic station',is_simulated:true},handoffs:[],telemetry:[],guided_check_gate:{audit_valid:true},approved_checks:[]});

test('40,000 incident summaries produce only eight technician detail reads, at most three concurrent',async t=>{
  const queue=Array.from({length:40000},(_,i)=>incident(i));let active=0,peak=0,calls=0;
  t.mock.method(api,'getIncidents',async()=>queue);
  t.mock.method(api,'getIncident',async id=>{calls++;active++;peak=Math.max(peak,active);await nextTick();active--;return bundle(incident(Number(id.split('_')[1])));});
  const root=stubRoot();await renderTechView(root,ctx());
  assert.equal(calls,8);assert.equal(peak,3);
  assert.equal((root.innerHTML.match(/data-inc-card=/g)||[]).length,8);
  assert.match(root.innerHTML,/40000 cases/);assert.match(root.innerHTML,/Page 1 of 5000/);
});

test('abandoned technician page stops detail fanout after current batch',async t=>{
  const queue=Array.from({length:100},(_,i)=>incident(i));const resolvers=[];let active=true;
  t.mock.method(api,'getIncidents',async()=>queue);
  t.mock.method(api,'getIncident',id=>new Promise(resolve=>resolvers.push(()=>resolve(bundle(incident(Number(id.split('_')[1])))))));
  const root=stubRoot();const pending=renderTechView(root,{...ctx(),isCurrent:()=>active});await nextTick();
  assert.equal(resolvers.length,3);active=false;root.innerHTML='NEW ROUTE';resolvers.forEach(resolve=>resolve());
  await pending;assert.equal(resolvers.length,3);assert.equal(root.innerHTML,'NEW ROUTE');
});

test('40,000 Operations incident summaries render a bounded first page',async t=>{
  const queue=Array.from({length:40000},(_,i)=>incident(i));
  t.mock.method(api,'getDashboard',async()=>({incidents:queue,stations:[],audit_summary:goodChain,kpis:{active_incidents:queue.length}}));
  t.mock.method(api,'getAudit',async()=>({events:[],chain_status:goodChain}));
  const root=stubRoot();await renderOpsView(root,{...ctx(),lastRole:'ops'});
  assert.equal((root.innerHTML.match(/data-open-incident=/g)||[]).length,25);
  assert.match(root.innerHTML,/Page 1 of 1600/);
  assert.match(root.innerHTML,/40000/);
});

test('unkeyed oversized mutation result requires state inspection',async t=>{
  let calls=0;
  mockFetch(t,async()=>{calls++;return response(null,503,'MUTATION_RESULT_UNAVAILABLE');});
  const action=()=>api.closeIncident('FIXTURE_UNAVAILABLE',{actor_role:'ops'});
  await assert.rejects(action(),error=>error.code==='MUTATION_RESULT_UNAVAILABLE');
  await assert.rejects(action(),error=>error.code==='WRITE_OUTCOME_UNCERTAIN');
  assert.equal(calls,1);
});

test('late Operations audit response cannot repaint refreshed incident snapshot or audit badge',async t=>{
  let count=0,release;
  const first={...incident(1),title:'OLD SNAPSHOT'},second={...incident(2),title:'NEW SNAPSHOT'};
  t.mock.method(api,'getDashboard',async()=>({incidents:[++count===1?first:second],stations:[],audit_summary:goodChain,kpis:{active_incidents:1}}));
  t.mock.method(api,'getAudit',async()=>({events:[],chain_status:goodChain}));
  t.mock.method(api,'verifyAudit',()=>new Promise(resolve=>release=resolve));
  const controls=new Map();
  const root={...stubRoot(),querySelector(selector){
    if(!['#ops-verify-audit-btn','#ops-refresh-btn'].includes(selector))return null;
    const control={disabled:false,addEventListener(_type,fn){controls.set(selector,{fn,control});}};
    return control;
  }};
  const badgeUpdates=[];
  await renderOpsView(root,{...ctx(),lastRole:'ops',updateAuditBadge:chain=>badgeUpdates.push(chain)});
  assert.match(root.innerHTML,/OLD SNAPSHOT/);
  const oldAudit=controls.get('#ops-verify-audit-btn');
  const pending=oldAudit.fn({currentTarget:oldAudit.control});
  controls.get('#ops-refresh-btn').fn();await nextTick();
  assert.match(root.innerHTML,/NEW SNAPSHOT/);
  const updatesBefore=badgeUpdates.length;
  release({valid:false,hash_valid:false,semantic_history:{valid:false}});await pending;
  assert.match(root.innerHTML,/NEW SNAPSHOT/);assert.doesNotMatch(root.innerHTML,/OLD SNAPSHOT/);
  assert.equal(badgeUpdates.length,updatesBefore);
});
