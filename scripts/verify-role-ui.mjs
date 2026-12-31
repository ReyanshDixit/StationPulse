import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { initDatabase, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/server/app.js';
import { createLocalHttpServer } from '../src/server/perimeter.js';
import { CONFIG } from '../src/config.js';
CONFIG.LLM_PROVIDER='none';CONFIG.DEMO_MODE=true;CONFIG.OPENAI_API_KEY='';CONFIG.GEMINI_API_KEY='';
const binary=process.env.CHROMIUM_BIN;
if(!binary||!fs.existsSync(binary))throw Error('Set CHROMIUM_BIN to a local Chromium or Chrome executable. No browser is downloaded.');
const folder=fs.mkdtempSync(path.join(os.tmpdir(),'stationpulse-role-visual-'));
const chrome=spawn(binary,['--headless','--disable-gpu','--no-sandbox','--disable-dev-shm-usage','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0',`--user-data-dir=${folder}/profile`,'--no-first-run','--no-default-browser-check','about:blank'],{stdio:['ignore','ignore','pipe']});
let port; let err='';
chrome.stderr.on('data',chunk=>{err+=chunk; const m=err.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);if(m)port=Number(m[1]);});
let ws, id=0; const pending=new Map(), events=[], allNetwork=[];const results=[];const servers=[];const guidedServers=[];const guidedResults=[];const origins=new Set();
function cdp(method,params={}) { return new Promise((resolve,reject)=>{const key=++id;const timer=setTimeout(()=>{pending.delete(key);reject(Error(`CDP timeout ${method}`));},10000);pending.set(key,{resolve,reject,timer});ws.send(JSON.stringify({id:key,method,params}));}); }
async function evaluate(expression){const result=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(result.exceptionDetails)throw Error('Browser evaluation failed');return result.result.value;}
async function waitFor(predicate,timeout=10000){const end=Date.now()+timeout;for(;Date.now()<end;){if(await predicate())return;await sleep(80);}throw Error('Render wait timed out');}
try{
  await waitFor(()=>!!port);
  const targets=await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page=targets.find(x=>x.type==='page'); if(!page)throw Error('No headless page');
  ws=new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res,rej)=>{ws.addEventListener('open',res,{once:true});ws.addEventListener('error',rej,{once:true});});
  ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const p=pending.get(m.id);if(p){clearTimeout(p.timer);pending.delete(m.id);if(m.error)p.reject(Error(m.error.message));else p.resolve(m.result);}}else {events.push(m);if(m.method==='Network.requestWillBeSent')allNetwork.push(m.params.request.url);}});
  await cdp('Page.enable'); await cdp('Runtime.enable'); await cdp('Network.enable'); await cdp('Log.enable');
  for(const width of [320,393,768,1440]){
    const db=initDatabase(':memory:');seedDatabase(db);
    const server=createLocalHttpServer(createApp({db,logger:()=>{}}));await new Promise(r=>server.listen(0,'127.0.0.1',r));servers.push([server,db]);
    const origin=`http://127.0.0.1:${server.address().port}`;origins.add(origin);
    await cdp('Emulation.setDeviceMetricsOverride',{width,height:width<768?900:1000,deviceScaleFactor:1,mobile:false});
    events.length=0;await cdp('Page.navigate',{url:origin+'/#ops'});
    await waitFor(async()=>await evaluate(`Boolean(document.querySelector('#app-view')&&document.querySelector('.role-tab[data-role="ops"]')&&document.querySelector('#app-view').getAttribute('aria-busy')==='false')`));
    for(const role of ['ops','partner','tech','driver']){
      events.length=0;
      await evaluate(`document.querySelector('.role-tab[data-role="${role}"]').click()`);
      await waitFor(async()=>await evaluate(`document.querySelector('.role-tab[data-role="${role}"]').getAttribute('aria-current')==='page' && document.querySelector('#app-view').getAttribute('aria-busy')==='false' && !document.querySelector('#app-view .loading-panel')`));
      await evaluate('document.fonts.ready.then(()=>true)');
      await sleep(100);
      const stat=await evaluate(`(()=>{const root=document.querySelector('#app-view'); const body=document.body;const links=[...document.querySelectorAll('button:not([disabled]),a[href],select,input,textarea')].filter(x=>x.getClientRects().length);const unnamed=links.filter(x=>!((x.getAttribute('aria-label')||x.getAttribute('aria-labelledby')||x.innerText||x.getAttribute('title')||x.getAttribute('placeholder')||x.labels?.[0]?.innerText||'').trim())).map(x=>x.tagName+':'+x.type);return {width:innerWidth,scrollWidth:document.documentElement.scrollWidth,bodyWidth:body.scrollWidth,heading:root.querySelector('h1,h2')?.textContent?.trim()||'',textLength:root.innerText.length,error:!!root.querySelector('.error-banner'),font:getComputedStyle(body).fontFamily,dmSans:document.fonts.check('400 16px "DM Sans"'),unnamed:unnamed.length,unnamedTypes:unnamed.slice(0,12),role:location.hash,italics:[...root.querySelectorAll('*')].filter(x=>getComputedStyle(x).fontStyle==='italic'&&x.getClientRects().length).length};})()`);
      const image=await cdp('Page.captureScreenshot',{format:'png',fromSurface:true});fs.writeFileSync(path.join(folder,`${role}-${width}.png`),Buffer.from(image.data,'base64'));
      const exceptions=events.filter(x=>x.method==='Runtime.exceptionThrown').length;
      const outside=events.filter(x=>x.method==='Network.requestWillBeSent'&&!x.params.request.url.startsWith(origin)&&!x.params.request.url.startsWith('data:')).map(x=>new URL(x.params.request.url).origin);
      const contrast=await evaluate(`(()=>{const parse=c=>{const nums=c.match(/[0-9.]+/g)?.map(Number);return nums?.length>=3?[nums[0],nums[1],nums[2],nums.length===4?nums[3]:1]:null};const blend=(fg,bg)=>fg.slice(0,3).map((c,i)=>c*fg[3]+bg[i]*(1-fg[3]));const luminance=c=>c.map(v=>{const x=v/255;return x<=.04045?x/12.92:((x+.055)/1.055)**2.4}).reduce((a,v,i)=>a+v*[.2126,.7152,.0722][i],0);const problems=[];let min=Infinity,n=0;for(const el of document.querySelectorAll('body *')){if(!el.getClientRects().length||el.closest('[aria-hidden="true"],:disabled')||!Array.from(el.childNodes).some(x=>x.nodeType===3&&x.textContent.trim())||['SCRIPT','STYLE'].includes(el.tagName))continue;const st=getComputedStyle(el);if(st.visibility!=='visible'||Number(st.opacity)<.99)continue;const fg=parse(st.color);if(!fg)continue;const layers=[];for(let x=el;x;x=x.parentElement){const c=parse(getComputedStyle(x).backgroundColor);if(c&&c[3]>0){layers.push(c);if(c[3]===1)break;}}let bg=[255,255,255];for(const layer of layers.reverse())bg=blend(layer,bg);const l1=luminance(blend(fg,bg)),l2=luminance(bg);const ratio=(Math.max(l1,l2)+.05)/(Math.min(l1,l2)+.05);const size=parseFloat(st.fontSize),weight=parseFloat(st.fontWeight);const goal=size>=24||(size>=18.67&&weight>=700)?3:4.5;n++;if(goal===4.5)min=Math.min(min,ratio);if(ratio<goal-.02)problems.push({ratio:+ratio.toFixed(2),goal,cls:el.className?.baseVal||String(el.className),text:el.textContent.trim().slice(0,60)});}return {normalMin:Number.isFinite(min)?+min.toFixed(2):null,checked:n,issues:problems.slice(0,14),issueCount:problems.length};})()`);
      const result={role,width,...stat,exceptions,external:[...new Set(outside)],contrast};results.push(result);console.log(JSON.stringify(result));
    }
    if(width===1440){
      const qu=selector=>evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
      const click=selector=>waitFor(async()=>await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el||el.disabled)return false;el.click();return true;})()`));
      const state=()=>db.prepare('SELECT state FROM incidents WHERE id=?').get('inc_seed_1001').state;
      const waitElement=selector=>waitFor(()=>qu(selector));
      await click('.role-tab[data-role="ops"]');await waitElement('#ops-sim-tel-form');
      await evaluate(`(()=>{const f=document.querySelector('#ops-sim-tel-form');f.elements.station_id.value='STN-NCR-01';f.elements.station_id.dispatchEvent(new Event('change',{bubbles:true}));f.elements.bay_id.value='B2';f.elements.preset.value='HEALTHY';f.querySelector('button[type=submit]').click();return true;})()`);
      await waitFor(()=>db.prepare("SELECT error_code FROM telemetry_snapshots WHERE station_id='STN-NCR-01' AND bay_code='B2' ORDER BY observed_at DESC,rowid DESC LIMIT 1").get()?.error_code===null);
      await click('.role-tab[data-role="partner"]');await waitElement('[data-check-form="CHK_LED_STATUS"]');
      for(const check of ['CHK_LED_STATUS','CHK_RESEAT_CONNECTOR_OFF']){
        const target=`[data-check-form="${check}"]`;await waitElement(target+' button[type="submit"]:not(:disabled)');
        const before=db.prepare('SELECT count(*) n FROM check_executions WHERE incident_id=? AND check_id=?').get('inc_seed_1001',check).n;
        await waitFor(async()=>await evaluate(`(()=>{const f=document.querySelector(${JSON.stringify(target)}),button=f?.querySelector('button[type=submit]');if(!button||button.disabled)return false;f.elements.outcome.value='PASS';button.click();return true;})()`));
        await waitFor(()=>db.prepare('SELECT count(*) n FROM check_executions WHERE incident_id=? AND check_id=?').get('inc_seed_1001',check).n>before);
      }
      await waitFor(()=>state()==='VERIFYING');await waitElement('#partner-run-verify');await click('#partner-run-verify');await waitFor(()=>state()==='VERIFIED');
      await waitElement('#partner-open-detail');await click('#partner-open-detail');await waitElement('#det-confirm-form');
      if(await evaluate(`document.querySelector('#det-confirm-form [name=attestation]').checked`))throw Error('Attestation unexpectedly prechecked');
      await click('#det-confirm-form [name=attestation]');await waitElement('#det-confirm-form [value=APPROVE]:not(:disabled)');await click('#det-confirm-form [value=APPROVE]');
      await waitFor(()=>db.prepare("SELECT count(*) n FROM human_confirmations WHERE incident_id='inc_seed_1001' AND decision='APPROVE'").get().n>0);
      await click('.role-tab[data-role="ops"]');await waitElement('[data-open-incident="inc_seed_1001"]');await click('[data-open-incident="inc_seed_1001"]');await waitElement('#det-attempt-close-btn:not(:disabled)');await click('#det-attempt-close-btn');await waitFor(()=>state()==='CLOSED');
      if(db.prepare("SELECT status FROM bays WHERE id='STN-NCR-01:B2'").get().status!=='AVAILABLE'||!verifyAuditChain(db).valid||!verifyAuditHistory(db).valid)throw Error('Closure postcondition failed');
      await sleep(4700);const shot=await cdp('Page.captureScreenshot',{format:'png',fromSurface:true});fs.writeFileSync(path.join(folder,'browser-happy-path-closed.png'),Buffer.from(shot.data,'base64'));
      console.log('BROWSER_HAPPY_PATH PASS: Ops healthy fixture, partner check outcomes, AUTO verification, explicit partner confirmation, Ops closure, bay availability and hash+semantic audit.');
      await click('.role-tab[data-role="partner"]');await waitElement('#partner-station-select');await evaluate(`(()=>{const s=document.querySelector('#partner-station-select');s.value='STN-NCR-02';s.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`);await waitFor(async()=>await evaluate(`document.querySelector('#partner-incident-select')?.value==='inc_seed_1002'`));
      if(await evaluate(`document.querySelectorAll('[data-check-form]').length!==0`))throw Error('Locked station offered guided actions');
      console.log('BROWSER_LOCKED_ROLE PASS: safety locked partner has no check form.');
    }
  }
  for (const width of [320,1440]) {
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'stationpulse-guide-db-'));
    const dbPath=path.join(directory,'stationpulse.db');
    const original=initDatabase(dbPath);seedDatabase(original);
    original.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const originalHead=verifyAuditChain(original).head_hash;
    const originalChecksum=createHash('sha256').update(fs.readFileSync(dbPath)).digest('hex');
    let active=original;
    const app=createApp({db:original,dbPath,onGenerationChange:next=>{active=next;},logger:()=>{}});
    const server=createLocalHttpServer(app);
    guidedServers.push({server,app,directory});
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const origin=`http://127.0.0.1:${server.address().port}`;origins.add(origin);
    await cdp('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
    events.length=0;
    await cdp('Page.navigate',{url:origin+'/#ops'});
    await waitFor(async()=>await evaluate(`document.querySelector('#app-view')?.getAttribute('aria-busy')==='false'`));
    const click=selector=>waitFor(async()=>await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el||el.disabled||el.hidden)return false;el.focus();el.click();return true;})()`));
    const guideReady=()=>evaluate(`Boolean(document.querySelector('#guided-demo-guide')&&!document.querySelector('#start-guided-demo-btn').disabled)`);
    await click('#guided-demo-btn');await waitFor(guideReady);
    if(active!==original)throw Error('Opening the guide changed the generation without approval');
    const before=await evaluate(`(()=>{const d=document.querySelector('.modal-dialog'),guide=document.querySelector('#guided-demo-guide');return {documentOverflow:document.documentElement.scrollWidth>innerWidth,dialogOverflow:d.scrollWidth>d.clientWidth,steps:guide.querySelectorAll('[data-demo-destination]:not(:disabled)').length,startVisible:document.querySelector('#start-guided-demo-btn').getBoundingClientRect().bottom<=d.getBoundingClientRect().bottom,focused:document.activeElement===d};})()`);
    if(before.documentOverflow||before.dialogOverflow||before.steps!==14||!before.startVisible||!before.focused)throw Error('Guide responsive/accessibility constraint failed');
    const opened=await cdp('Page.captureScreenshot',{format:'png',fromSurface:true});
    fs.writeFileSync(path.join(folder,`guided-demo-${width}.png`),Buffer.from(opened.data,'base64'));
    await cdp('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await cdp('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await waitFor(async()=>await evaluate(`!document.querySelector('#guided-demo-guide')&&document.activeElement?.id==='guided-demo-btn'`));
    if(active!==original)throw Error('Cancelling the guide changed the generation');
    await click('#guided-demo-btn');await waitFor(guideReady);
    await waitFor(()=>app.capacitySnapshot().admission.active_total===0);
    await click('#start-guided-demo-btn');
    await waitFor(async()=>active!==original&&await evaluate(`document.querySelector('#guided-demo-guide')?.textContent.includes('Fresh demo created')&&document.querySelector('[data-demo-destination="4"]')?.disabled===false`));
    if(!verifyAuditChain(active).valid||!verifyAuditHistory(active).valid)throw Error('Activated demo audit invalid');
    const previous=new DatabaseSync(dbPath,{readOnly:true});
    try{if(verifyAuditChain(previous).head_hash!==originalHead||!verifyAuditHistory(previous).valid||createHash('sha256').update(fs.readFileSync(dbPath)).digest('hex')!==originalChecksum)throw Error('Previous generation history changed');}finally{previous.close();}
    const created=await cdp('Page.captureScreenshot',{format:'png',fromSurface:true});
    fs.writeFileSync(path.join(folder,`guided-demo-activated-${width}.png`),Buffer.from(created.data,'base64'));
    await click('[data-demo-destination="4"]');
    await waitFor(async()=>await evaluate(`location.hash==='#partner'&&document.querySelector('#partner-station-select')?.value==='STN-NCR-02'&&document.querySelector('#partner-incident-select')?.value==='inc_seed_1002'`));
    if(await evaluate(`document.querySelectorAll('[data-check-form]').length!==0`))throw Error('Guided locked incident offered a guided check');
    await click('#guided-demo-btn');
    await waitFor(async()=>await evaluate(`document.querySelector('[data-demo-destination="7"]')?.disabled===false`));
    if(await evaluate(`!document.querySelector('#start-guided-demo-btn').disabled`))throw Error('Partner role offered fresh generation activation');
    await click('[data-demo-destination="7"]');
    await waitFor(async()=>await evaluate(`location.hash==='#incident/inc_seed_1003'&&document.querySelector('.role-tab[data-role="ops"]').getAttribute('aria-current')==='page'&&Boolean(document.querySelector('#det-attempt-close-btn')?.disabled)`));
    if(await evaluate(`document.querySelector('#app-view')?.getAttribute('aria-busy')!=='false'`))await waitFor(async()=>await evaluate(`document.querySelector('#app-view')?.getAttribute('aria-busy')==='false'`));
    const activeAfterLaunch=active;
    CONFIG.LLM_PROVIDER='OPENAI';CONFIG.OPENAI_API_KEY='fixture-nonsecret';
    try {
      await click('#guided-demo-btn');
      await waitFor(async()=>await evaluate(`document.querySelector('#guided-demo-status')?.textContent.includes('model provider')`));
      if(!(await evaluate(`document.querySelector('#start-guided-demo-btn').disabled&&document.querySelectorAll('[data-demo-destination]:not(:disabled), [data-demo-track]:not(:disabled)').length===0`))||active!==activeAfterLaunch)throw Error('Configured provider allowed guided demo activation or navigation');
    } finally { CONFIG.LLM_PROVIDER='none';CONFIG.DEMO_MODE=true;CONFIG.OPENAI_API_KEY=''; }
    if(events.some(event=>event.method==='Runtime.exceptionThrown'))throw Error('Guided demo browser exception');
    guidedResults.push({width,activation:'PASS',explicit_approval:'PASS',prior_history_preserved:'PASS',guide_destinations:14,locked_partner:'PASS',blocked_closure:'PASS',provider_blocked:'PASS',responsive:'PASS',escape_focus:'PASS'});
    console.log(`BROWSER_GUIDED_DEMO PASS width=${width}: fresh verified generation, retained original checksum, responsive guide, role links, blocked closure and configured provider.`);
  }
  for(const width of [320,1440]){
    const db=initDatabase(':memory:');seedDatabase(db);
    const server=createLocalHttpServer(createApp({db,logger:()=>{}}));await new Promise(r=>server.listen(0,'127.0.0.1',r));servers.push([server,db]);
    const origin=`http://127.0.0.1:${server.address().port}`;origins.add(origin);
    await cdp('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
    events.length=0;await cdp('Page.navigate',{url:origin+'/#ops'});
    const present=selector=>waitFor(()=>evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`));
    const click=selector=>waitFor(()=>evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el||el.disabled||el.hidden||!el.getClientRects().length)return false;el.click();return true;})()`));
    const submit=(selector,fields)=>waitFor(()=>evaluate(`(()=>{const form=document.querySelector(${JSON.stringify(selector)}),button=form?.querySelector('button[type=submit]');if(!button||button.disabled)return false;for(const [name,value] of Object.entries(${JSON.stringify(fields)})){const field=form.elements[name];if(!field)return false;if(field.type==='checkbox')field.checked=value;else field.value=value;field.dispatchEvent(new Event('change',{bubbles:true}));}if(!form.checkValidity())return false;button.click();return true;})()`));
    const screen=async name=>{
      const valid=await evaluate(`(()=>{const view=document.querySelector('#app-view');const controls=[...view.querySelectorAll('button:not(:disabled),input:not(:disabled),textarea,select')].filter(x=>x.getClientRects().length);return document.documentElement.scrollWidth<=innerWidth&&document.body.scrollWidth<=innerWidth&&controls.every(el=>(el.getAttribute('aria-label')||el.innerText||el.labels?.[0]?.innerText||el.getAttribute('placeholder')||'').trim())&&!view.querySelector('.error-banner');})()`);
      if(!valid)throw Error('Battery track layout or controls failed '+name+' width '+width);
      const shot=await cdp('Page.captureScreenshot',{format:'png',fromSurface:true});fs.writeFileSync(path.join(folder,`${name}-${width}.png`),Buffer.from(shot.data,'base64'));
    };
    await click('#guided-demo-btn');await click('[data-demo-track="allocate"]');
    await present('#battery-allocation-form');await submit('#battery-allocation-form',{station_id:'STN-NCR-04',driver_id:'demo-driver',trip_km:'25',load:'light'});
    await present('[data-allocation-outcome="ALLOCATED"]');
    const allocated=db.prepare("SELECT id FROM batteries WHERE status='ISSUED'").get()?.id;if(!allocated)throw Error('Actual allocation not recorded');
    await screen('battery-allocation');
    await submit('#battery-allocation-form',{station_id:'STN-NCR-02',driver_id:'demo-other',trip_km:'120',load:'heavy'});await present('[data-allocation-outcome="NO_MATCH"]');
    if(db.prepare("SELECT count(*) n FROM batteries WHERE status='ISSUED'").get().n!==1)throw Error('No-match modified issued stock');
    await click('.track-tab[data-track="custody"]');await present('#battery-handover-form');
    await submit('#battery-handover-form',{battery_id:allocated,from_holder:'station:STN-NCR-04',to_holder:'repair:demo-tech',condition:'OK',respondent:'demo-driver',note:'Synthetic mismatch observation'});
    await present('[data-case-status="OPEN"]');await present('#battery-case-evidence-form');
    await submit('#battery-case-evidence-form',{note:'Synthetic custody receipt reviewed'});
    await waitFor(()=>evaluate("document.querySelector('#custody-case-detail')?.textContent.includes('Synthetic custody receipt reviewed')"));
    if(!(await evaluate("document.querySelector('#battery-case-close-form button[type=submit]').disabled")))throw Error('Closure allowed before response');
    await screen('battery-custody');
    await click('.role-tab[data-role="driver"]');await click('.track-tab[data-track="custody"]');await present('#battery-case-response-form');
    if(await evaluate("Boolean(document.querySelector('#battery-handover-form,#battery-case-evidence-form,#battery-case-close-form'))"))throw Error('Driver exposed staff mutations');
    await submit('#battery-case-response-form',{note:'Synthetic driver response to evidence'});await present('[data-case-status="RESPONDED"]');
    await click('.role-tab[data-role="ops"]');await click('.track-tab[data-track="custody"]');await present('#battery-case-close-form');
    await submit('#battery-case-close-form',{resolution:'MISMATCH_CORRECTED',note:'Synthetic Operations reviewed both sides',reviewed:true});
    await present('[data-case-status="CLOSED"]');
    await submit('#battery-handover-form',{battery_id:allocated,from_holder:'driver:demo-driver',to_holder:'station:STN-NCR-04',condition:'OK',respondent:'demo-driver',note:'Synthetic recorded return after case review'});
    await waitFor(()=>evaluate("document.querySelector('#custody-status')?.textContent.includes('Handover recorded')"));
    if(db.prepare('SELECT status FROM batteries WHERE id=?').get(allocated)?.status!=='QUARANTINE'||!verifyAuditChain(db).valid||!verifyAuditHistory(db).valid)throw Error('Custody postcondition failed');
    await screen('battery-custody-closed');
    if(events.some(event=>event.method==='Runtime.exceptionThrown'))throw Error('Battery track browser exception');
    console.log(`BROWSER_BATTERY_TRACKS PASS width=${width}: allocation, no suitable pack, mismatch, evidence, invited response, Ops closure and quarantined return.`);
  }
  fs.writeFileSync(path.join(folder,'guided-demo-result.json'),JSON.stringify(guidedResults,null,2));
  fs.writeFileSync(path.join(folder,'result.json'),JSON.stringify(results,null,2));console.log('BROWSER_EVIDENCE',folder);
  const external=allNetwork.filter(u=>{try{return !u.startsWith('data:')&&u!=='about:blank'&&!origins.has(new URL(u).origin);}catch{return true;}});
  const failures=results.filter(x=>x.scrollWidth>x.width||x.bodyWidth>x.width||x.exceptions||x.external.length||x.error||x.textLength<100||!x.dmSans||x.unnamed||x.italics||!x.contrast.checked||x.contrast.issueCount);
  if(external.length){console.log('UNEXPECTED_EXTERNAL_REQUESTS',external.length);process.exitCode=1;}
  console.log('FAILED_CELLS',failures.length);if(failures.length)process.exitCode=1;
}finally{if(ws)ws.close();for(const [server,db] of servers){server.closeAllConnections();await new Promise(r=>server.close(r));db.close();}for(const {server,app,directory} of guidedServers){server.closeAllConnections();await new Promise(r=>server.close(r));app.closeOwnedDatabase();fs.rmSync(directory,{recursive:true,force:true});}chrome.kill('SIGTERM');}
