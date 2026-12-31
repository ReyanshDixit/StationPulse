import test from 'node:test';
import assert from 'node:assert/strict';
import { CONFIG, getConfiguredEngineName } from '../src/config.js';
import { ADAPTER_LIMITS, LOCAL_RECOVERY_MODEL, LOCAL_RECOVERY_TOOLS } from '../src/agent/llm-adapter.js';
import { initDatabase, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createIncident, getIncidentBundle } from '../src/services/incident-service.js';
import { api } from '../public/js/api.js';
import { renderIncidentDetailView } from '../public/js/views/incident-detail.js';

function setup(t,{timeout=1000}={}) {
  const old={LLM_PROVIDER:CONFIG.LLM_PROVIDER,LLM_TIMEOUT_MS:CONFIG.LLM_TIMEOUT_MS};
  Object.assign(CONFIG,{LLM_PROVIDER:'ollama',LLM_TIMEOUT_MS:timeout});
  const db=initDatabase(':memory:');
  seedDatabase(db);
  t.after(()=>{Object.assign(CONFIG,old);db.close();});
  return db;
}
function report(overrides={}) {
  return {station_id:'STN-NCR-04',affected_bay_ids:['B1'],category:'CONNECTOR_ISSUE',
    title:'Synthetic fixture private-title-marker',description:'Synthetic report private-description-marker',
    reporter_role:'partner',reporter_name:'Synthetic private-person-marker',symptoms:['no_current'],...overrides};
}
const reply=p=>new Response(JSON.stringify({model:LOCAL_RECOVERY_MODEL,done:true,message:{role:'assistant',content:JSON.stringify(p)}}));
function request(url,init) {
  assert.equal(url,'http://127.0.0.1:11434/api/chat');
  assert.equal(init.redirect,'error');
  assert.deepEqual(init.headers,{'Content-Type':'application/json'});
  assert.ok(Buffer.byteLength(init.body)<=ADAPTER_LIMITS.requestBytes);
  assert.doesNotMatch(init.body,/private-(title|description|person)-marker|STN-NCR-|reporter_name|FIXTURE_PRIVATE/);
  const body=JSON.parse(init.body);
  assert.equal(body.model,LOCAL_RECOVERY_MODEL);
  assert.equal(body.stream,false);
  assert.equal(body.think,false);
  assert.ok(body.options.num_predict<=ADAPTER_LIMITS.tokens);
  assert.equal(body.format.additionalProperties,false);
  return JSON.parse(body.messages[1].content);
}
function assertNoAuthority(db,incident) {
  const bundle=getIncidentBundle(db,incident.id);
  assert.equal(bundle.closure_gate.allowed,false);
  assert.equal(bundle.handoffs.length,0);
  assert.equal(bundle.human_confirmations.length,0);
  assert.equal(bundle.verification_checks.length,0);
  assert.equal(db.prepare("SELECT status FROM bays WHERE station_id='STN-NCR-04' AND bay_code='B1'").get().status,'UNAVAILABLE');
  assert.equal(verifyAuditChain(db).valid,true);
  assert.equal(verifyAuditHistory(db).valid,true);
  return bundle;
}

for (const [index,tool] of LOCAL_RECOVERY_TOOLS.entries()) {
  test('local provider chooses scoped '+tool+' and returns validated evidence citation',async t=>{
    const db=setup(t);
    let calls=0;
    t.mock.method(globalThis,'fetch',async (url,init)=>{
      const ctx=request(url,init);
      if (++calls===1) {
        assert.deepEqual(ctx,{category:'CONNECTOR_ISSUE',tools:LOCAL_RECOVERY_TOOLS});
        return reply({tool_index:index});
      }
      assert.equal(ctx.evidence_tool,tool);
      assert.equal(ctx.evidence_ref,'E1');
      if (index===0) assert.deepEqual(Object.keys(ctx.evidence).sort(),['current_a','error_present','fresh','mains_v','output_v','temp_c']);
      if (index===1) assert.ok(ctx.evidence.check_ids.every(id=>ctx.check_options.includes(id)));
      if (index===2) assert.deepEqual(Object.keys(ctx.evidence).sort(),['eta_minutes','fresh_eligible_count','ready_packs']);
      return reply({cause_index:1,check_index:1,evidence_ref:'E1'});
    });
    assert.equal(getConfiguredEngineName(),'llm-ollama');
    const result=await createIncident(db,report());
    assert.equal(calls,2);
    assert.equal(result.orchestration.engine,'llm-ollama-advisory');
    const bundle=assertNoAuthority(db,result.incident);
    const triage=bundle.agent_runs.find(run=>run.stream==='triage');
    const trace=triage.structured_output.model_trace;
    assert.equal(trace.evidence_tool,tool);
    assert.equal(trace.model_calls,2);
    assert.equal(trace.model,LOCAL_RECOVERY_MODEL);
    assert.equal(trace.advisory_only,true);
    assert.equal(trace.prioritized_cause,bundle.incident.likely_causes[0].cause);
    assert.equal(trace.prioritized_check_id,bundle.incident.recommended_check_ids[0]);
    const selected=bundle.tool_invocations.find(log=>log.id===trace.evidence_invocation_id);
    assert.equal(selected.tool_name,tool);
    assert.equal(selected.validation_ok,true);
    assert.equal(selected.agent_run_id,triage.id);
    assert.deepEqual(bundle.audit_events.find(event=>event.payload?.model_advisory)?.payload.model_advisory,trace);
    assert.deepEqual(new Set(bundle.incident.recommended_check_ids),new Set(['CHK_LED_STATUS','CHK_VISUAL_CABLE_DEBRIS','CHK_RESEAT_CONNECTOR_OFF','CHK_TRY_KNOWN_GOOD_PACK']));
  });
}

for (const [name,proposals] of [
  ['out-of-range tool',[{tool_index:3}]],
  ['model-supplied write or input',[{tool_index:0,tool:'update_bay_availability',args:{station_id:'STN-NCR-02'}}]],
  ['fabricated citation',[{tool_index:0},{cause_index:0,check_index:0,evidence_ref:'E2'}]],
  ['unknown check',[{tool_index:0},{cause_index:0,check_index:999,evidence_ref:'E1'}]],
  ['generated unsafe prose',[{tool_index:0},{cause_index:0,check_index:0,evidence_ref:'E1',instructions:'FIXTURE_UNSAFE_TEXT'}]],
]) {
  test('local provider rejects '+name+' and keeps deterministic authority',async t=>{
    const db=setup(t);
    let calls=0;
    t.mock.method(globalThis,'fetch',async(url,init)=>{request(url,init);return reply(proposals[calls++]);});
    const result=await createIncident(db,report());
    assert.equal(calls,proposals.length);
    assert.equal(result.orchestration.engine,'deterministic-fallback');
    const bundle=assertNoAuthority(db,result.incident);
    const triage=bundle.agent_runs.find(run=>run.stream==='triage');
    assert.equal(triage.structured_output.model_trace,undefined);
    assert.equal(triage.structured_output.provider_fallback_reason,'PROVIDER_PROPOSAL_INVALID');
    assert.doesNotMatch(JSON.stringify(triage),/FIXTURE_UNSAFE_TEXT/);
  });
}

test('hazard prevents model recommendation and never authorizes restoration or dispatch',async t=>{
  const db=setup(t);
  t.mock.method(globalThis,'fetch',()=>assert.fail('Hazard must not call model'));
  const result=await createIncident(db,report({description:'Synthetic smoke hazard'}));
  assert.equal(result.incident.state,'ESCALATED');
  assert.equal(result.incident.safety_locked,true);
  const bundle=getIncidentBundle(db,result.incident.id);
  assert.equal(bundle.handoffs[0].status,'DRAFT');
  assert.equal(bundle.incident.recommended_check_ids.length,0);
  assert.equal(fetch.mock.callCount(),0);
  assert.equal(verifyAuditHistory(db).valid,true);
});

test('local missing service and shared deadline fall back without claiming successful model trace',async t=>{
  const db=setup(t,{timeout:20});
  let calls=0;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    request(url,init);
    if(++calls===1) return reply({tool_index:0});
    return new Promise(()=>{});
  });
  const result=await createIncident(db,report());
  assert.equal(calls,2);
  assert.equal(result.orchestration.engine,'deterministic-fallback');
  const bundle=assertNoAuthority(db,result.incident);
  assert.equal(bundle.agent_runs.find(run=>run.stream==='triage').structured_output.provider_fallback_reason,'PROVIDER_TIMEOUT');
});

test('Ops view shows exact selected tool and invocation, not authority or raw output',async t=>{
  const db=setup(t);
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>reply(++calls===1?{tool_index:0}:{cause_index:1,check_index:2,evidence_ref:'E1'}));
  const result=await createIncident(db,report());
  const bundle=getIncidentBundle(db,result.incident.id);
  const trace=bundle.agent_runs.find(run=>run.stream==='triage').structured_output.model_trace;
  t.mock.method(api,'getIncident',async()=>bundle);
  const root={innerHTML:'',classList:{add(){},remove(){}},querySelector(){return null;},querySelectorAll(){return[];}};
  await renderIncidentDetailView(root,result.incident.id,{lastRole:'ops',isCurrent:()=>true,refreshAuditBadge(){},navigateRole(){}});
  assert.match(root.innerHTML,/Model advisory/);
  assert.ok(root.innerHTML.includes(trace.evidence_invocation_id));
  assert.ok(root.innerHTML.includes(trace.prioritized_check_id));
  assert.match(root.innerHTML,/deterministic safety gates and human review remain authoritative/);
});

for (const phase of [1,2]) {
  test('local advice is discarded when scoped telemetry changes during model call '+phase,async t=>{
    const db=setup(t);
    let calls=0;
    t.mock.method(globalThis,'fetch',async(url,init)=>{
      request(url,init);
      calls++;
      if(calls===phase) db.prepare(`INSERT INTO telemetry_snapshots(id,station_id,bay_code,mains_voltage_v,mains_frequency_hz,output_voltage_v,output_current_a,ambient_temp_c,pack_temp_c,error_code,network_status,observed_at,is_simulated) VALUES('tel_model_stale','STN-NCR-04','B1',230,50,58,14,29,51,NULL,'CONNECTED',?,1)`).run(new Date().toISOString());
      return reply(calls===1?{tool_index:0}:{cause_index:0,check_index:0,evidence_ref:'E1'});
    });
    const result=await createIncident(db,report());
    assert.equal(calls,phase);
    assert.equal(result.incident.state,'ESCALATED');
    assert.equal(result.incident.safety_locked,true);
    assert.equal(result.orchestration.engine,'deterministic-fallback');
    const row=db.prepare("SELECT * FROM incidents WHERE id=?").get(result.incident.id);
    const run=db.prepare("SELECT * FROM agent_runs WHERE incident_id=? AND stream='triage' ORDER BY rowid").get(row.id);
    assert.deepEqual(JSON.parse(run.structured_output_json),{});
    assert.equal(run.engine,'deterministic-fallback');
    assert.match(run.summary,/aborted/);
    assert.equal(db.prepare("SELECT status FROM bays WHERE station_id='STN-NCR-04' AND bay_code='B1'").get().status,'LOCKED_SAFETY');
    assert.equal(verifyAuditHistory(db).valid,true);
  });
}

test('adaptive loop requests a second different scoped read and cites its audited invocation',async t=>{
  const db=setup(t);
  let calls=0;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const ctx=request(url,init);
    calls++;
    if(calls===1) return reply({tool_index:0});
    if(calls===2){
      assert.equal(ctx.evidence_ref,'E1');
      assert.deepEqual(ctx.tools,LOCAL_RECOVERY_TOOLS);
      assert.deepEqual(ctx.actions,['finalize','request_more_evidence']);
      return reply({action_index:1,cause_index:0,check_index:0,evidence_ref:'E1',next_tool_index:1});
    }
    assert.deepEqual(ctx.evidence_steps.map(step=>[step.ref,step.tool]),[['E1','read_station_telemetry'],['E2','get_approved_checks']]);
    assert.ok(ctx.evidence_steps[1].evidence.check_ids.every(id=>ctx.check_options.includes(id)));
    return reply({cause_index:1,check_index:1,evidence_ref:'E2'});
  });
  const result=await createIncident(db,report());
  assert.equal(calls,3);
  assert.equal(result.incident.state,'GUIDED_CHECKS');
  assert.equal(result.orchestration.engine,'llm-ollama-advisory');
  const bundle=assertNoAuthority(db,result.incident);
  const triage=bundle.agent_runs.find(run=>run.stream==='triage');
  const trace=triage.structured_output.model_trace;
  assert.equal(trace.model_calls,3);
  assert.equal(trace.evidence_ref,'E2');
  assert.equal(trace.evidence_tool,'get_approved_checks');
  assert.deepEqual(trace.evidence_steps.map(step=>[step.ref,step.tool]),[['E1','read_station_telemetry'],['E2','get_approved_checks']]);
  assert.equal(new Set(trace.evidence_steps.map(step=>step.invocation_id)).size,2);
  for(const step of trace.evidence_steps){
    const log=bundle.tool_invocations.find(entry=>entry.id===step.invocation_id);
    assert.equal(log.tool_name,step.tool);
    assert.equal(log.validation_ok,true);
    assert.equal(log.agent_run_id,triage.id);
  }
  assert.equal(trace.evidence_invocation_id,trace.evidence_steps[1].invocation_id);
  assert.deepEqual(bundle.audit_events.find(event=>event.payload?.model_advisory)?.payload.model_advisory,trace);
  assert.deepEqual(new Set(bundle.incident.recommended_check_ids),new Set(['CHK_LED_STATUS','CHK_VISUAL_CABLE_DEBRIS','CHK_RESEAT_CONNECTOR_OFF','CHK_TRY_KNOWN_GOOD_PACK']));
});

test('adaptive finalize on first evidence keeps two calls and one cited step',async t=>{
  const db=setup(t);
  let calls=0;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    request(url,init);
    return reply(++calls===1?{tool_index:2}:{action_index:0,cause_index:0,check_index:0,evidence_ref:'E1',next_tool_index:2});
  });
  const result=await createIncident(db,report());
  assert.equal(calls,2);
  const bundle=assertNoAuthority(db,result.incident);
  const trace=bundle.agent_runs.find(run=>run.stream==='triage').structured_output.model_trace;
  assert.equal(trace.model_calls,2);
  assert.equal(trace.evidence_steps.length,1);
  assert.equal(trace.evidence_tool,'find_driver_alternatives');
});

for(const [name,proposals,reason] of [
  ['duplicate second tool',[{tool_index:0},{action_index:1,cause_index:0,check_index:0,evidence_ref:'E1',next_tool_index:0}],'PROVIDER_PROPOSAL_INVALID'],
  ['unknown second tool index',[{tool_index:0},{action_index:1,cause_index:0,check_index:0,evidence_ref:'E1',next_tool_index:3}],'PROVIDER_PROPOSAL_INVALID'],
  ['model-supplied second tool name and arguments',[{tool_index:0},{action_index:1,cause_index:0,check_index:0,evidence_ref:'E1',next_tool_index:1,tool:'update_bay_availability',args:{station_id:'STN-NCR-02'}}],'PROVIDER_PROPOSAL_INVALID'],
  ['third evidence request',[{tool_index:0},{action_index:1,cause_index:0,check_index:0,evidence_ref:'E1',next_tool_index:1},{cause_index:0,check_index:0,evidence_ref:'E2',next_tool_index:2}],'PROVIDER_PROPOSAL_INVALID'],
  ['fabricated second citation',[{tool_index:0},{action_index:1,cause_index:0,check_index:0,evidence_ref:'E1',next_tool_index:1},{cause_index:0,check_index:0,evidence_ref:'E3'}],'PROVIDER_PROPOSAL_INVALID'],
  ['freeform unsafe advice on finalize',[{tool_index:0},{action_index:1,cause_index:0,check_index:0,evidence_ref:'E1',next_tool_index:1},{cause_index:0,check_index:0,evidence_ref:'E2',instructions:'FIXTURE_UNSAFE_TEXT'}],'PROVIDER_PROPOSAL_INVALID'],
]) {
  test('adaptive loop rejects '+name+' and falls back without authority',async t=>{
    const db=setup(t);
    let calls=0;
    t.mock.method(globalThis,'fetch',async(url,init)=>{request(url,init);return reply(proposals[calls++]);});
    const result=await createIncident(db,report());
    assert.equal(calls,proposals.length);
    assert.equal(result.incident.state,'GUIDED_CHECKS');
    assert.equal(result.orchestration.engine,'deterministic-fallback');
    const bundle=assertNoAuthority(db,result.incident);
    const triage=bundle.agent_runs.find(run=>run.stream==='triage');
    assert.equal(triage.structured_output.model_trace,undefined);
    assert.equal(triage.structured_output.provider_fallback_reason,reason);
    assert.doesNotMatch(JSON.stringify(triage),/FIXTURE_UNSAFE_TEXT/);
  });
}

test('adaptive loop budget exhaustion on third call falls back within shared deadline',async t=>{
  const db=setup(t,{timeout:30});
  let calls=0;
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    request(url,init);
    calls++;
    if(calls===1) return reply({tool_index:0});
    if(calls===2) return reply({action_index:1,cause_index:0,check_index:0,evidence_ref:'E1',next_tool_index:1});
    return new Promise(()=>{});
  });
  const result=await createIncident(db,report());
  assert.equal(calls,3);
  assert.equal(result.incident.state,'GUIDED_CHECKS');
  assert.equal(result.orchestration.engine,'deterministic-fallback');
  const bundle=assertNoAuthority(db,result.incident);
  const triage=bundle.agent_runs.find(run=>run.stream==='triage');
  assert.equal(triage.structured_output.model_trace,undefined);
  assert.equal(triage.structured_output.provider_fallback_reason,'PROVIDER_TIMEOUT');
});

for(const phase of [2,3]) {
  test('adaptive advice is discarded when scoped telemetry changes during model call '+phase,async t=>{
    const db=setup(t);
    let calls=0;
    t.mock.method(globalThis,'fetch',async(url,init)=>{
      request(url,init);
      calls++;
      if(calls===phase) db.prepare(`INSERT INTO telemetry_snapshots(id,station_id,bay_code,mains_voltage_v,mains_frequency_hz,output_voltage_v,output_current_a,ambient_temp_c,pack_temp_c,error_code,network_status,observed_at,is_simulated) VALUES('tel_adaptive_stale','STN-NCR-04','B1',230,50,58,14,29,51,NULL,'CONNECTED',?,1)`).run(new Date().toISOString());
      if(calls===1) return reply({tool_index:0});
      if(calls===2) return reply({action_index:1,cause_index:0,check_index:0,evidence_ref:'E1',next_tool_index:1});
      return reply({cause_index:0,check_index:0,evidence_ref:'E2'});
    });
    const result=await createIncident(db,report());
    assert.equal(result.incident.state,'ESCALATED');
    assert.equal(result.incident.safety_locked,true);
    assert.equal(result.orchestration.engine,'deterministic-fallback');
    const run=db.prepare("SELECT * FROM agent_runs WHERE incident_id=? AND stream='triage' ORDER BY rowid").get(result.incident.id);
    assert.deepEqual(JSON.parse(run.structured_output_json),{});
    assert.equal(db.prepare("SELECT status FROM bays WHERE station_id='STN-NCR-04' AND bay_code='B1'").get().status,'LOCKED_SAFETY');
    assert.equal(verifyAuditChain(db).valid,true);
    assert.equal(verifyAuditHistory(db).valid,true);
  });
}

test('Ops view shows both adaptive evidence steps and cited invocation',async t=>{
  const db=setup(t);
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>reply(++calls===1?{tool_index:0}:calls===2?{action_index:1,cause_index:0,check_index:0,evidence_ref:'E1',next_tool_index:2}:{cause_index:1,check_index:2,evidence_ref:'E2'}));
  const result=await createIncident(db,report());
  const bundle=getIncidentBundle(db,result.incident.id);
  const trace=bundle.agent_runs.find(run=>run.stream==='triage').structured_output.model_trace;
  t.mock.method(api,'getIncident',async()=>bundle);
  const root={innerHTML:'',classList:{add(){},remove(){}},querySelector(){return null;},querySelectorAll(){return[];}};
  await renderIncidentDetailView(root,result.incident.id,{lastRole:'ops',isCurrent:()=>true,refreshAuditBadge(){},navigateRole(){}});
  for(const step of trace.evidence_steps){
    assert.ok(root.innerHTML.includes(step.tool),step.tool);
    assert.ok(root.innerHTML.includes(step.invocation_id),step.invocation_id);
  }
  assert.match(root.innerHTML,/Cited evidence/);
  assert.match(root.innerHTML,/deterministic safety gates and human review remain authoritative/);
});
