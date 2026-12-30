import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, scryptSync } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';

const identities = { operator: 'ops', partner: 'partner', technician: 'technician', 'other-tech': 'technician', driver: 'driver' };
const fixturePassword = 'Synthetic rehearsal fixture 481';
const root = path.resolve(import.meta.dirname, '..');

async function organization(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-organization-workflow-'));
  const dataDir = path.join(directory, 'organization');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  const accountFile = path.join(directory, 'accounts.json');
  const accounts = Object.entries(identities).map(([username, role]) => {
    const salt = randomBytes(16);
    return { username, role, salt: salt.toString('hex'), password_hash: scryptSync(fixturePassword, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex') };
  });
  fs.writeFileSync(accountFile, JSON.stringify({ version: 1, accounts }), { mode: 0o600 });
  const configFile = path.join(directory, 'organization.env');
  fs.writeFileSync(configFile, `HOST=127.0.0.1\nPORT=0\nSTATIONPULSE_MODE=organization\nSTATIONPULSE_DB_PATH=${path.join(dataDir, 'stationpulse.db')}\nSTATIONPULSE_AUTH_FILE=${accountFile}\nSTATIONPULSE_LLM_PROVIDER=none\nOPENAI_API_KEY=\nGEMINI_API_KEY=\n`, { mode: 0o600 });
  const shield = path.join(directory, 'offline.mjs');
  fs.writeFileSync(shield, 'globalThis.fetch = () => { throw new Error("Unexpected outbound request in rehearsal fixture"); };\n', { mode: 0o600 });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('STATIONPULSE_') || ['HOST','PORT','OPENAI_API_KEY','GEMINI_API_KEY','NODE_OPTIONS','MAX_TELEMETRY_AGE_MS','MAX_VERIFICATION_CHECK_AGE_MS','DUPLICATE_REPORT_WINDOW_MS'].includes(key)) delete env[key];
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', shield, 'scripts/configured.mjs', 'organization', '--config-file', configFile], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', ended = false;
  child.stdout.on('data', chunk => { output += chunk.toString(); if (output.length > 200000) child.kill('SIGTERM'); });
  child.stderr.on('data', chunk => { output += chunk.toString(); if (output.length > 200000) child.kill('SIGTERM'); });
  const exit = new Promise(resolve => { child.once('exit', (code, signal) => { ended = true; resolve({code,signal}); }); child.once('error', error => { ended=true; resolve({error}); }); });
  t.after(async () => { if (!ended) { child.kill('SIGTERM'); const timeout = setTimeout(() => { if(!ended)child.kill('SIGKILL'); }, 6000); await exit; clearTimeout(timeout); } fs.rmSync(directory, { recursive: true, force: true }); });
  const deadline = Date.now() + 10000;
  let origin;
  while (!ended && Date.now() < deadline) { origin = output.match(/URL\s+: (http:\/\/127\.0\.0\.1:\d+)/)?.[1]; if (origin) break; await pause(25); }
  assert.ok(origin, 'Organization server never announced a local URL');
  const cookies = new Map();
  async function request(username, method, route, body, expected, extra = {}) {
    const headers = { ...(body === undefined ? {} : {'Content-Type':'application/json', Origin:origin}), ...(cookies.has(username) ? {Cookie:cookies.get(username),...(method==='POST'&&!route.startsWith('/api/auth/')?{'X-StationPulse-Actor':username}:{})} : {}), ...extra };
    const response = await fetch(origin + route, { method, headers, ...(body === undefined ? {} : {body:JSON.stringify(body)}), signal:AbortSignal.timeout(5000) });
    const result = await response.json();
    assert.equal(response.status, expected, `${method} ${route}: ${JSON.stringify(result)}`);
    assert.equal(result.ok, expected < 400);
    return {data:result.data,error:result.error,headers:response.headers};
  }
  async function login(username) {
    const result=await request(username,'POST','/api/auth/login',{username,password:fixturePassword},200);
    assert.deepEqual(result.data.user,{username,role:identities[username]});
    const value=result.headers.get('Set-Cookie'); assert.match(value,/HttpOnly/i); assert.match(value,/SameSite=Strict/i);
    cookies.set(username,value.split(';')[0]);
  }
  return { request, login, cookies, checkLogs:()=>{assert.doesNotMatch(output,new RegExp(fixturePassword));for(const item of accounts)assert.ok(!output.includes(item.password_hash));for(const cookie of cookies.values())assert.ok(!output.includes(cookie));} };
}

const actor = role => ({ actor_role: role, actor_name: 'Impersonated fixture' });
const confirm = (role,id) => ({ role, confirmed_by:'Impersonated fixture', verification_check_id:id, decision:'APPROVE', attestation:true });

test('actual configured organization launch separates role authentication from synthetic safety and closure gates', async t => {
  const {request,login,cookies,checkLogs}=await organization(t);
  const anonymous=await request(null,'GET','/api/auth/session',undefined,200);
  assert.deepEqual(anonymous.data,{mode:'organization', authenticated:false, user:null});
  await request(null,'GET','/api/incidents',undefined,401);
  for(const username of Object.keys(identities))await login(username);
  const call=(user,method,route,body,status=200,headers={})=>request(user,method,route,body,status,headers);
  await call('driver','GET','/api/incidents',undefined,403);
  const stations=(await call('driver','GET','/api/stations')).data;
  assert.ok(stations.length>0);assert.ok(stations.every(station=>!Object.hasOwn(station,'batteries')&&!Object.hasOwn(station,'latest_telemetry')));
  await call('partner','POST','/api/simulate/telemetry',{station_id:'STN-NCR-01',bay_id:'B2',preset:'HEALTHY'},403);
  await call('operator','POST','/api/simulate/telemetry',{station_id:'STN-NCR-01',bay_id:'B2',preset:'HEALTHY'},403,{'X-StationPulse-Actor':'other-tech'});
  await call('operator','POST','/api/simulate/telemetry',{station_id:'STN-NCR-01',bay_id:'B2',preset:'HEALTHY'},201,{'Idempotency-Key':'org-e2e-telemetry'});
  const guided='/api/incidents/INC-1001';
  for(const check_id of ['CHK_LED_STATUS','CHK_RESEAT_CONNECTOR_OFF'])await call('partner','POST',guided+'/checks',{...actor('partner'),check_id,outcome:'PASS'});
  const proof=(await call('partner','POST',guided+'/verify',{...actor('partner'),mode:'AUTO'})).data;
  assert.equal(proof.incident.state,'VERIFIED');
  await call('operator','POST',guided+'/close',actor('ops'),409);
  await call('partner','POST',guided+'/confirm',confirm('ops',proof.verification_check.id),403);
  await call('partner','POST',guided+'/confirm',confirm('partner',proof.verification_check.id));
  const closed=(await call('operator','POST',guided+'/close',actor('ops'))).data;
  assert.equal(closed.incident.state,'CLOSED');
  const locked='/api/incidents/INC-1002';
  await call('operator','POST',locked+'/assign-tech',{assigned_by:'Impersonated fixture',assigned_by_role:'ops',technician_name:'technician'});
  await call('other-tech','POST',locked+'/start-repair',actor('technician'),403);
  await call('technician','POST',locked+'/start-repair',actor('technician'));
  await call('technician','POST',locked+'/repair-evidence',{...actor('technician'),summary:'Synthetic assigned completion',ready_for_verification:true});
  await pause(3);
  for(const bay_id of ['B1','B2'])await call('operator','POST','/api/simulate/telemetry',{station_id:'STN-NCR-02',bay_id,preset:'HEALTHY'},201);
  const lockedProof=(await call('technician','POST',locked+'/verify',{...actor('technician'),mode:'AUTO'})).data;
  assert.equal(lockedProof.gate.allowed,true);
  await call('technician','POST',locked+'/confirm',confirm('technician',lockedProof.verification_check.id));
  assert.equal((await call('operator','POST',locked+'/close',actor('ops'))).data.incident.state,'CLOSED');
  await call('operator','POST','/api/demo/reset',{actor_role:'ops',confirmation:'CREATE_NEW_SIMULATION',offline_demo:true},403);
  const audit=(await call('operator','GET','/api/audit?limit=100')).data;
  assert.ok(audit.events.some(event=>event.actor_role==='ops'&&event.actor_name==='operator'));
  assert.ok(audit.events.some(event=>event.actor_role==='partner'&&event.actor_name==='partner'));
  assert.ok(audit.events.some(event=>event.actor_role==='technician'&&event.actor_name==='technician'));
  assert.ok(!JSON.stringify(audit).includes('Impersonated fixture'));
  const verify=(await call('operator','GET','/api/audit/verify')).data;
  assert.equal(verify.hash_valid,true);assert.equal(verify.semantic_history.valid,true);
  await call('driver','POST','/api/auth/logout',{});
  assert.ok(cookies.get('driver'));
  await call('driver','GET','/api/stations',undefined,401);
  checkLogs();
});
