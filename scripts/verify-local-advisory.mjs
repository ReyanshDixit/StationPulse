import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { CONFIG } from '../src/config.js';
import { initDatabase, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/server/app.js';
import { createLocalHttpServer } from '../src/server/perimeter.js';

if (CONFIG.MODE !== 'simulation' || CONFIG.LLM_PROVIDER !== 'ollama') throw Error('Explicitly select local simulation Ollama provider for this verification.');
const binary=process.env.CHROMIUM_BIN;
if(!binary||!fs.existsSync(binary))throw Error('Set CHROMIUM_BIN to an existing Chromium browser executable.');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'stationpulse-advisory-browser-'));
const db=initDatabase(':memory:');
seedDatabase(db);
const server=createLocalHttpServer(createApp({db,logger:()=>{}}));
await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
const origin='http://127.0.0.1:'+server.address().port;
const chrome=spawn(binary,['--headless','--disable-gpu','--no-sandbox','--disable-dev-shm-usage','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0','--user-data-dir='+dir+'/profile','--no-first-run','--no-default-browser-check','about:blank'],{stdio:['ignore','ignore','pipe']});
let port,ws,id=0, exited=false;
chrome.on('exit',()=>{exited=true;});
chrome.stderr.on('data',part=>{const match=String(part).match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);if(match)port=Number(match[1]);});
const pending=new Map(), errors=[];
const cdp=(method,params={})=>new Promise((resolve,reject)=>{
  const request=++id;
  const timer=setTimeout(()=>{pending.delete(request);reject(Error('Browser test timeout'));},10000);
  pending.set(request,{resolve,reject,timer});
  ws.send(JSON.stringify({id:request,method,params}));
});
async function evaluate(expression){
  const out=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
  if(out.exceptionDetails)throw Error('Browser test expression failure');
  return out.result.value;
}
async function waitFor(predicate,ms=20000){
  for(const end=Date.now()+ms;Date.now()<end;await sleep(80))if(await predicate())return;
  throw Error('Browser test timed out waiting for visible state');
}
try{
  await waitFor(()=>Boolean(port),10000);
  const targets=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();
  const page=targets.find(x=>x.type==='page');
  assert.ok(page);
  ws=new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
  ws.addEventListener('message',event=>{
    const m=JSON.parse(event.data);
    const rec=pending.get(m.id);
    if(rec){clearTimeout(rec.timer);pending.delete(m.id);m.error?rec.reject(Error('Browser call failed')):rec.resolve(m.result);}
    else if(m.method==='Runtime.exceptionThrown')errors.push('Runtime.exceptionThrown');
  });
  await cdp('Page.enable');await cdp('Runtime.enable');
  await cdp('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await cdp('Page.navigate',{url:origin+'/#ops'});
  await waitFor(()=>evaluate(`Boolean(document.querySelector('#ops-new-fault-btn')&&!document.querySelector('#ops-new-fault-btn').disabled)`));
  await evaluate(`document.querySelector('#ops-new-fault-btn').click()`);
  await waitFor(()=>evaluate(`Boolean(document.querySelector('#new-fault-form'))`));
  const start=Date.now();
  await evaluate(`(()=>{const q=s=>document.querySelector(s);q('#nf-station').value='STN-NCR-04';q('#nf-station').dispatchEvent(new Event('change',{bubbles:true}));q('#nf-category').value='CONNECTOR_ISSUE';[...document.querySelectorAll('#nf-bays input')].forEach(input=>{input.checked=input.value==='B1';input.dispatchEvent(new Event('change',{bubbles:true}));});q('#nf-title').value='Synthetic live advisory fixture';q('#nf-desc').value='Synthetic charging observation';q('#nf-submit-btn').click();return true;})()`);
  await waitFor(()=>evaluate(`!!document.querySelector('[aria-label="Local model advisory"],[aria-label="Deterministic advisory fallback"]')`),22000);
  const row=db.prepare("SELECT * FROM incidents WHERE title='Synthetic live advisory fixture'").get();
  assert.ok(row);
  const run=db.prepare("SELECT * FROM agent_runs WHERE incident_id=? AND stream='triage' ORDER BY rowid DESC LIMIT 1").get(row.id);
  const structured=JSON.parse(run.structured_output_json);
  assert.equal(run.engine,'llm-ollama-advisory',structured.provider_fallback_reason||'No validated live advisory');
  const trace=structured.model_trace;
  assert.ok(trace.model_calls===2||trace.model_calls===3);
  assert.ok(Array.isArray(trace.evidence_steps)&&trace.evidence_steps.length>=1&&trace.evidence_steps.length<=2);
  assert.equal(new Set(trace.evidence_steps.map(step=>step.tool)).size,trace.evidence_steps.length);
  assert.equal(new Set(trace.evidence_steps.map(step=>step.invocation_id)).size,trace.evidence_steps.length);
  for(const step of trace.evidence_steps){
    const stepInvocation=db.prepare('SELECT * FROM tool_invocations WHERE id=?').get(step.invocation_id);
    assert.equal(stepInvocation.validation_ok,1);
    assert.equal(stepInvocation.agent_run_id,run.id);
    assert.equal(stepInvocation.tool_name,step.tool);
    assert.ok((await evaluate(`document.querySelector('[aria-label="Local model advisory"]').innerText`)).includes(step.invocation_id));
  }
  const cited=trace.evidence_steps.find(step=>step.ref===trace.evidence_ref);
  assert.ok(cited);
  assert.equal(cited.tool,trace.evidence_tool);
  assert.equal(cited.invocation_id,trace.evidence_invocation_id);
  const invocation=db.prepare('SELECT * FROM tool_invocations WHERE id=?').get(trace.evidence_invocation_id);
  assert.equal(invocation.validation_ok,1);
  assert.equal(invocation.agent_run_id,run.id);
  assert.equal(invocation.tool_name,trace.evidence_tool);
  assert.ok((await evaluate(`document.querySelector('[aria-label="Local model advisory"]').innerText`)).includes(trace.evidence_invocation_id));
  assert.equal(row.state,'GUIDED_CHECKS');
  assert.equal(await evaluate(`document.querySelector('#det-attempt-close-btn').disabled`),true);
  assert.equal(verifyAuditChain(db).valid,true);
  assert.equal(verifyAuditHistory(db).valid,true);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,engine:run.engine,state:row.state,model:trace.model,model_calls:trace.model_calls,selected_tool:trace.evidence_tool,evidence_steps:trace.evidence_steps,cited_evidence_ref:trace.evidence_ref,prioritized_check_id:trace.prioritized_check_id,evidence_log_verified:true,ui_advisory_visible:true,closure_denied:true,audit_chain_valid:true,semantic_history_valid:true,elapsed_ms:Date.now()-start},null,2));
} finally {
  ws?.close();
  if(!exited){chrome.kill('SIGTERM');await Promise.race([new Promise(resolve=>chrome.once('exit',resolve)),sleep(3000)]);if(!exited)chrome.kill('SIGKILL');}
  await new Promise(resolve=>server.close(resolve));
  db.close();
  fs.rmSync(dir,{recursive:true,force:true});
}