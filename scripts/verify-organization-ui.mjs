import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, scryptSync } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { CONFIG } from '../src/config.js';
import { initDatabase, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/server/app.js';
import { createLocalHttpServer } from '../src/server/perimeter.js';
import { createOrganizationAuth, AUTH_LIMITS } from '../src/server/auth.js';

const binary=process.env.CHROMIUM_BIN;
if(!binary||!fs.existsSync(binary))throw Error('Set CHROMIUM_BIN to a local Chromium or Chrome executable.');
CONFIG.LLM_PROVIDER='none';CONFIG.OPENAI_API_KEY='';CONFIG.GEMINI_API_KEY='';
const folder=fs.mkdtempSync(path.join(os.tmpdir(),'stationpulse-auth-browser-'));
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'stationpulse-auth-fixtures-'));
const password=randomBytes(24).toString('hex');
const usernames=[['fixture-ops','ops'],['fixture-tech','technician'],['fixture-driver','driver']];
const accounts=usernames.map(([username,role])=>{
  const salt=randomBytes(16);
  return {username,role,salt:salt.toString('hex'),password_hash:scryptSync(password,salt,64,{N:16384,r:8,p:1,maxmem:64*1024*1024}).toString('hex')};
});
const accountFile=path.join(temp,'accounts.json');
fs.writeFileSync(accountFile,JSON.stringify({version:1,accounts}),{mode:0o600});
const chrome=spawn(binary,['--headless','--disable-gpu','--no-sandbox','--disable-dev-shm-usage','--remote-debugging-address=127.0.0.1','--remote-debugging-port=0',`--user-data-dir=${temp}/browser`,'--no-first-run','--no-default-browser-check','about:blank'],{stdio:['ignore','ignore','pipe']});
let debugPort;
chrome.stderr.on('data',chunk=>{const match=chunk.toString().match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);if(match)debugPort=Number(match[1]);});
let ws, sequence=0;
const pending=new Map(), exceptions=[], requestedPaths=[], origins=new Set(), servers=[];
function cdp(method,params={}){
  return new Promise((resolve,reject)=>{
    const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(Error(`CDP timeout: ${method}`));},10000);
    pending.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params}));
  });
}
async function evaluate(expression){
  const result=await cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
  if(result.exceptionDetails)throw Error('Browser evaluation failed');
  return result.result.value;
}
async function waitFor(predicate,label){
  const deadline=Date.now()+10000;
  while(Date.now()<deadline){if(await predicate())return;await sleep(60);}
  throw Error(`Browser assertion timed out: ${label}`);
}
const click=selector=>waitFor(()=>evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el||el.disabled||el.hidden||!el.getClientRects().length)return false;el.focus();el.click();return true;})()`),selector);
const element=selector=>waitFor(()=>evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`),selector);
async function login(username,secret=password){
  await element('#organization-login');
  const cleared=await evaluate(`(()=>{const f=document.querySelector('#organization-login');f.elements.username.value=${JSON.stringify(username)};f.elements.password.value=${JSON.stringify(secret)};f.requestSubmit();return f.elements.password.value==='';})()`);
  if(!cleared)throw Error('Password control was not cleared synchronously');
}
async function screenshot(filename){const shot=await cdp('Page.captureScreenshot',{format:'png',fromSurface:true});fs.writeFileSync(path.join(folder,filename),Buffer.from(shot.data,'base64'));}
async function expectRole(role,username,heading){
  await waitFor(()=>evaluate(`document.querySelector('#app-view')?.getAttribute('aria-busy')==='false'&&document.querySelector('#app-view h1')?.textContent===${JSON.stringify(heading)}`),heading);
  const valid=await evaluate(`(()=>{const tabs=[...document.querySelectorAll('.role-tab')].filter(b=>b.getClientRects().length);return tabs.length===1&&tabs[0].dataset.role===${JSON.stringify(role)}&&document.querySelector('#session-identity').textContent.startsWith(${JSON.stringify(username)})&&document.querySelector('#guided-demo-btn').hidden&&document.querySelector('#reset-demo-btn').hidden&&!document.cookie.includes('stationpulse_session')&&localStorage.length===0&&sessionStorage.length===0&&document.documentElement.scrollWidth<=innerWidth;})()`);
  if(!valid)throw Error('Organization workspace identity, role, layout or storage constraint failed');
}
async function expectLocked(){
  await element('#organization-login');
  const valid=await evaluate(`document.querySelector('#workspace-actions').hidden&&document.querySelector('.role-tabs').hidden&&!document.querySelector('#app-view').textContent.includes('INC-1001')&&document.querySelector('#auth-password').value===''&&document.documentElement.scrollWidth<=innerWidth`);
  if(!valid)throw Error('Locked workspace leaked role controls or incident data');
}
try {
  await waitFor(()=>Boolean(debugPort),'Chromium debug port');
  const targets=await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  ws=new WebSocket(targets.find(item=>item.type==='page').webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
  ws.addEventListener('message',event=>{
    const message=JSON.parse(event.data);
    if(message.id){const item=pending.get(message.id);if(item){clearTimeout(item.timer);pending.delete(message.id);message.error?item.reject(Error('CDP request failed')):item.resolve(message.result);}}
    else if(message.method==='Runtime.exceptionThrown')exceptions.push(true);
    else if(message.method==='Network.requestWillBeSent'){const url=message.params.request.url;try{const parsed=new URL(url);if(parsed.protocol==='http:'||parsed.protocol==='https:')requestedPaths.push({origin:parsed.origin,path:parsed.pathname});}catch{}}
  });
  await cdp('Page.enable');await cdp('Runtime.enable');await cdp('Network.enable');
  for(const width of [320,1440]){
    let clock=1000;
    const auth=createOrganizationAuth({file:accountFile,now:()=>clock});
    const db=initDatabase(':memory:');seedDatabase(db);
    const server=createLocalHttpServer(createApp({db,auth,logger:()=>{}}));
    servers.push({server,db});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const origin=`http://127.0.0.1:${server.address().port}`;origins.add(origin);
    await cdp('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
    await cdp('Page.navigate',{url:origin+'/#ops'});
    await expectLocked();
    if(requestedPaths.some(item=>item.origin===origin&&item.path.startsWith('/api/')&&item.path!=='/api/auth/session'))throw Error('Protected data requested before login');
    await screenshot(`organization-login-${width}.png`);
    await login('fixture-ops',randomBytes(24).toString('hex'));
    await waitFor(()=>evaluate(`document.querySelector('#auth-status')?.textContent.includes('not confirmed')`),'invalid login');
    await expectLocked();
    await evaluate(`(()=>{const original=window.fetch.bind(window);window.fetch=async(path,opts)=>{if(path==='/api/auth/session'){window.fetch=original;const response=await original('/api/auth/login',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'fixture-driver',password:${JSON.stringify(password)}})});if(!response.ok)throw Error('Synthetic login rotation failed');}return original(path,opts);};return true;})()`);
    await login('fixture-ops');
    await waitFor(()=>evaluate(`document.querySelector('#auth-status')?.textContent.includes('not confirmed')`),'login confirmation identity mismatch');
    await expectLocked();
    await login('fixture-ops');
    await expectRole('ops','fixture-ops','Operations Recovery Control');
    await screenshot(`organization-ops-${width}.png`);
    await evaluate(`location.hash='#partner'`);
    await waitFor(()=>evaluate(`location.hash==='#ops'&&document.querySelector('#app-view')?.getAttribute('aria-busy')==='false'`),'role hash enforcement');
    const rotated=await evaluate(`fetch('/api/auth/login',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'fixture-driver',password:${JSON.stringify(password)}})}).then(r=>r.ok)`);
    if(!rotated)throw Error('Synthetic concurrent account rotation failed');
    await click('#ops-refresh-btn');await expectLocked();
    await waitFor(()=>evaluate(`document.querySelector('#auth-status')?.textContent.includes('account changed')`),'stale principal lock');
    await login('fixture-ops');
    await expectRole('ops','fixture-ops','Operations Recovery Control');
    const focusRotation=await evaluate(`fetch('/api/auth/login',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'fixture-driver',password:${JSON.stringify(password)}})}).then(r=>r.ok)`);
    if(!focusRotation)throw Error('Synthetic focus account rotation failed');
    await evaluate(`window.dispatchEvent(new Event('focus'))`);await expectLocked();
    await waitFor(()=>evaluate(`document.querySelector('#auth-status')?.textContent.includes('account changed')`),'focus principal lock');
    await evaluate(`window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}))`);
    await waitFor(()=>evaluate(`document.querySelector('#auth-status')?.textContent.includes('account changed')`),'persisted page principal lock');
    await expectLocked();
    await login('fixture-ops');
    await expectRole('ops','fixture-ops','Operations Recovery Control');
    await click('[data-open-incident="inc_seed_1002"]');await element('#det-assign-form');
    await evaluate(`(()=>{const f=document.querySelector('#det-assign-form');f.elements.technician_name.value='fixture-tech';f.requestSubmit();})()`);
    await waitFor(()=>db.prepare("SELECT assigned_tech_name FROM handoffs WHERE incident_id='inc_seed_1002'").get().assigned_tech_name==='fixture-tech','assigned named technician');
    if(!db.prepare("SELECT COUNT(*) count FROM audit_events WHERE actor_name='fixture-ops' AND incident_id='inc_seed_1002'").get().count)throw Error('Assignment audit identity mismatch');
    await click('#sign-out-btn');await expectLocked();
    await login('fixture-tech');
    await expectRole('tech','fixture-tech','Technician Queue');
    await element('[data-start-repair-form="inc_seed_1002"]');
    if(await evaluate(`Boolean(document.querySelector('[data-repair-form="inc_seed_1003"],[data-verify-form="inc_seed_1003"]'))`))throw Error('Unassigned technician mutation visible');
    await screenshot(`organization-tech-${width}.png`);
    clock+=AUTH_LIMITS.sessionTtlMs+1;
    await click('#tech-refresh-btn');await expectLocked();
    await login('fixture-driver');
    await expectRole('driver','fixture-driver','Nearby Swap Stations');
    await evaluate(`location.hash='#incident/inc_seed_1002'`);
    await waitFor(()=>evaluate(`location.hash==='#driver'&&document.querySelector('#app-view')?.getAttribute('aria-busy')==='false'`),'driver incident route enforcement');
    await click('#sign-out-btn');await expectLocked();
    if(auth.snapshot().sessions!==0||!verifyAuditChain(db).valid||!verifyAuditHistory(db).valid)throw Error('Final session or audit checks failed');
    console.log(`ORGANIZATION_UI PASS width=${width} unauthorized, invalid login, login-confirmation and focus-principal lock, stale-principal request lock, actor-bound assignment, role hash restriction, unassigned technician denial, expired session, driver restriction, logout, audit.`);
  }
  if(exceptions.length||requestedPaths.some(item=>!origins.has(item.origin)))throw Error('Browser exception or unexpected external request');
  console.log('ORGANIZATION_UI_EVIDENCE',folder);
} finally {
  if(ws)ws.close();
  for(const {server,db} of servers){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));db.close();}
  chrome.kill('SIGTERM');await sleep(200);fs.rmSync(temp,{recursive:true,force:true});
}
