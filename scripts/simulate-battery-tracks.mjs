import assert from 'node:assert/strict';

const args=process.argv.slice(2);
if(args.length&&!(args.length===1&&args[0]==='--json')){
  console.error('Usage: npm run simulate:batteries [-- --json]');process.exit(2);
}
Object.assign(process.env,{STATIONPULSE_MODE:'simulation',STATIONPULSE_AUTH_FILE:'',STATIONPULSE_DB_PATH:':memory:',STATIONPULSE_LLM_PROVIDER:'none',OPENAI_API_KEY:'',GEMINI_API_KEY:'',HOST:'127.0.0.1',PORT:'0'});
const {initDatabase,verifyAuditChain,verifyAuditHistory}=await import('../src/db/database.js');
const {seedDatabase}=await import('../src/db/seed.js');
const {createApp}=await import('../src/server/app.js');
const {createLocalHttpServer}=await import('../src/server/perimeter.js');
const db=initDatabase(':memory:');
let server;
const ops={actor_role:'ops',actor_name:'demo-ops'};
const driver={actor_role:'driver',actor_name:'demo-driver'};
try{
  seedDatabase(db);
  server=createLocalHttpServer(createApp({db,logger:()=>{}}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}`;
  let counter=0;
  async function request(route,body,expected=200,key){
    const response=await fetch(origin+route,{method:body===undefined?'GET':'POST',...(body===undefined?{}:{headers:{'Content-Type':'application/json','Idempotency-Key':key||`track-demo-${++counter}`},body:JSON.stringify(body)}),signal:AbortSignal.timeout(5000)});
    const result=await response.json();assert.equal(response.status,expected,`${route}: ${result.error?.code||'unexpected status'}`);assert.equal(result.ok,expected<400);return {data:result.data,error:result.error,replayed:response.headers.get('Idempotency-Replayed')==='true'};
  }
  const allocationBody={...ops,station_id:'STN-NCR-04',driver_id:'demo-driver',trip_km:25,load:'light'};
  const first=(await request('/api/batteries/allocate',allocationBody,200,'demo-pick-one')).data;
  assert.equal(first.outcome,'ALLOCATED');assert.ok(first.estimated_range_km>=first.required_trip_km);assert.ok(first.battery_id);
  const repeated=await request('/api/batteries/allocate',allocationBody,200,'demo-pick-one');assert.equal(repeated.replayed,true);assert.equal(repeated.data.battery_id,first.battery_id);
  const unavailable=(await request('/api/batteries/allocate',{...ops,station_id:'STN-NCR-02',driver_id:'demo-long-driver',trip_km:120,load:'heavy'})).data;
  assert.equal(unavailable.outcome,'NO_MATCH');assert.equal(unavailable.battery_id,null);
  const mismatch=(await request('/api/batteries/handover',{...ops,battery_id:first.battery_id,from_holder:'station:STN-NCR-04',to_holder:'repair:demo-tech',condition:'OK',respondent:'demo-driver',note:'Synthetic transfer receipt conflicts with current custodian.'})).data;
  assert.equal(mismatch.outcome,'CASE_OPENED');const caseId=mismatch.case?.case_id??mismatch.case_id;assert.ok(caseId);
  const route=`/api/batteries/cases/${encodeURIComponent(caseId)}`;
  await request(route+'/evidence',{...ops,note:'Synthetic intake record and allocation receipt compared.'});
  await request(route+'/close',{...ops,resolution:'MISMATCH_CORRECTED',note:'Synthetic premature closure attempt.'},409);
  await request(route+'/respond',{...driver,note:'Synthetic driver confirms the recorded allocation; transfer was not made.'});
  const closed=(await request(route+'/close',{...ops,resolution:'MISMATCH_CORRECTED',note:'Synthetic records reconciled; closure does not establish fault or pack readiness.'})).data;
  assert.equal(closed.outcome,'CLOSED');
  const returned=(await request('/api/batteries/handover',{...ops,battery_id:first.battery_id,from_holder:'driver:demo-driver',to_holder:'station:STN-NCR-04',condition:'OK',respondent:'demo-driver',note:'Synthetic witnessed return; separate inspection required.'})).data;
  assert.equal(returned.outcome,'RECORDED');
  const projection=(await request('/api/batteries/custody')).data;
  const pack=projection.batteries.find(row=>row.battery_id===first.battery_id);
  const resolved=projection.cases.find(row=>row.case_id===caseId);
  assert.equal(pack.holder,'station:STN-NCR-04');assert.notEqual(pack.status,'READY');assert.equal(resolved.status,'CLOSED');assert.equal(resolved.respondent,'demo-driver');assert.ok(resolved.evidence.length>0&&resolved.response);
  const audit=verifyAuditChain(db),history=verifyAuditHistory(db);assert.equal(audit.valid,true);assert.equal(history.valid,true);
  const apiAudit=(await request('/api/audit/verify')).data;assert.equal(apiAudit.valid,true);
  const report={ok:true,mode:'synthetic-only',allocation:{chosen:first.battery_id,estimated_range_km:first.estimated_range_km,requested_trip_km:first.required_trip_km,reason:first.reason,idempotent_replay:repeated.replayed,no_suitable:unavailable.outcome},custody:{mismatch_caught:true,evidence_count:resolved.evidence.length,response_recorded:Boolean(resolved.response),premature_closure_denied:true,case_status:resolved.status,final_holder:pack.holder,final_stock_status:pack.status},audit_chain:{valid:audit.valid,semantic_history:history.valid,events:audit.total_events},limitations:'Synthetic estimates, fictional actors and local stock only. No real trip guarantee, battery actuation, dispatch, or assignment of blame.'};
  console.log(JSON.stringify(report,null,2));
}catch(error){console.error(`Battery track simulation failed: ${error.code||error.name}`);process.exitCode=1;}
finally{if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}db.close();}
