import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, scryptSync } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';

const repository = path.resolve(import.meta.dirname, '..');
const markerName = '.stationpulse-organization.json';
const fixturePassword = ['synthetic', 'enrollment', 'fixture', 'only'].join('-');
const privateFixture = ['FIXTURE', 'NEVER', 'TRANSMIT'].join('_');
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const names = ['NODE_OPTIONS', 'HOST', 'PORT', 'STATIONPULSE_MODE', 'STATIONPULSE_AUTH_FILE', 'STATIONPULSE_DB_PATH', 'STATIONPULSE_LLM_PROVIDER', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'STATIONPULSE_LLM_TIMEOUT_MS', 'MAX_TELEMETRY_AGE_MS', 'MAX_VERIFICATION_CHECK_AGE_MS', 'DUPLICATE_REPORT_WINDOW_MS'];
function env(overrides={}) {
  const result = { ...process.env };
  for (const key of names) delete result[key];
  return { ...result, ...overrides };
}
function run(args, {input, overrides={}, cwd=repository}={}) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { cwd, env: env(overrides), input, encoding: 'utf8', timeout: 8000 });
}
function privateWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-org-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = path.join(dir, 'organization'); fs.mkdirSync(data, { mode: 0o700 });
  const accountFile = path.join(data, 'accounts.json'); const database = path.join(data, 'stationpulse.db');
  const marker = path.join(data, markerName); const configuration = path.join(dir, 'rehearsal.env');
  const fixture = { dir, data, accountFile, database, marker, configuration };
  writeConfig(fixture);
  return fixture;
}
function writeConfig(fixture, override={}) {
  const values = { STATIONPULSE_MODE: 'organization', STATIONPULSE_AUTH_FILE: `"${fixture.accountFile}"`, STATIONPULSE_DB_PATH: `"${fixture.database}"`, HOST: '127.0.0.1', PORT: '0', STATIONPULSE_LLM_PROVIDER: 'none', OPENAI_API_KEY: '', GEMINI_API_KEY: '', ...override };
  fs.writeFileSync(fixture.configuration, Object.entries(values).map(([key,value]) => `${key}=${value}`).join('\n')+'\n', {mode:0o600});
}
function configure(action,f){return run(['scripts/configured.mjs',action,'--config-file',f.configuration]);}
function enroll(f, username, role, password=fixturePassword) {
  return run(['scripts/provision-account.mjs', '--file', f.accountFile, '--username', username, '--role', role], { input: password+'\n' });
}
function noDisclosure(result) {
  const output = String(result.stdout)+String(result.stderr);
  assert.equal(output.includes(fixturePassword), false); assert.equal(output.includes(privateFixture), false);
}
async function start(f, t, direct=false) {
  const guard = path.join(f.dir,'network-guard.mjs'); fs.writeFileSync(guard,'globalThis.fetch=()=>{throw new Error("unexpected provider network request")};\n');
  const args = direct?['src/server/index.js']:['scripts/configured.mjs','organization','--config-file',f.configuration];
  const overrides = direct?{STATIONPULSE_MODE:'organization', STATIONPULSE_AUTH_FILE:f.accountFile, STATIONPULSE_DB_PATH:f.database, HOST:'127.0.0.1', PORT:'0'}:{};
  const child = spawn(process.execPath,['--disable-warning=ExperimentalWarning','--import',guard,...args],{cwd:repository,env:env(overrides),stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='',exited=false;
  child.stdout.on('data',bytes=>{stdout+=bytes.toString();if(stdout.length>64000)child.kill('SIGTERM');});
  child.stderr.on('data',bytes=>{stderr+=bytes.toString();if(stderr.length>64000)child.kill('SIGTERM');});
  const exit = new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>{exited=true;resolve({code,signal});});});
  t.after(async()=>{if(!exited){child.kill('SIGKILL');await exit.catch(()=>{});}});
  const deadline=Date.now()+10000;let url;
  while(!url&&!exited&&Date.now()<deadline){url=stdout.match(/URL\s+: (http:\/\/127\.0\.0\.1:\d+)/)?.[1];if(!url)await pause(25);}
  assert.ok(url, 'Organization startup failed: '+stderr.slice(0,512));
  assert.match(stdout,/authenticated single-organization synthetic rehearsal/);
  try {
    const unauth=await fetch(url+'/api/incidents',{signal:AbortSignal.timeout(3000)});assert.equal(unauth.status,401);
    const login=await fetch(url+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json',Origin:url},body:JSON.stringify({username:'operator',password:fixturePassword}),signal:AbortSignal.timeout(3000)});
    assert.equal(login.status,200);const session=login.headers.get('set-cookie')?.split(';')[0];assert.ok(session);
    const data=await fetch(url+'/api/incidents',{headers:{Cookie:session},signal:AbortSignal.timeout(3000)});assert.equal(data.status,200);
    const health=await fetch(url+'/api/health',{headers:{Cookie:session},signal:AbortSignal.timeout(3000)});assert.equal(health.status,200);assert.equal((await health.json()).data.engine,'deterministic-fallback');
  } finally { child.kill('SIGTERM'); }
  const stop=Date.now()+7000;while(!exited&&Date.now()<stop)await pause(25);
  assert.ok(exited);assert.equal((await exit).code,0);noDisclosure({stdout,stderr});
}

test('account enrollment is private, hash-only, bounded and preserves existing accounts on rejection',t=>{
  const f=privateWorkspace(t);
  for(const [user,role,pw] of [['tech-one','technician',fixturePassword],['operator','ops','a'.repeat(14)],['operator','ops','a'.repeat(129)]]){
    const result=enroll(f,user,role,pw);assert.equal(result.status,1);noDisclosure(result);assert.deepEqual(fs.readdirSync(f.data),[]);
  }
  const first=enroll(f,'operator','ops');assert.equal(first.status,0);noDisclosure(first);assert.equal(fs.statSync(f.accountFile).mode&0o777,0o600);
  const before=sha(f.accountFile);const duplicate=enroll(f,'operator','ops');assert.equal(duplicate.status,1);assert.equal(sha(f.accountFile),before);
  const second=enroll(f,'tech-one','technician');assert.equal(second.status,0);noDisclosure(second);
  const raw=fs.readFileSync(f.accountFile,'utf8');assert.equal(raw.includes(fixturePassword),false);
  const parsed=JSON.parse(raw);assert.equal(parsed.version,1);assert.deepEqual(parsed.accounts.map(a=>a.role),['ops','technician']);
  for(const a of parsed.accounts){assert.equal(a.salt.length,32);assert.equal(a.password_hash.length,128);assert.equal(scryptSync(fixturePassword,Buffer.from(a.salt,'hex'),64,{N:16384,r:8,p:1}).toString('hex'),a.password_hash);}
  assert.notEqual(parsed.accounts[0].salt,parsed.accounts[1].salt);
  fs.chmodSync(f.accountFile,0o644);const hash=sha(f.accountFile);assert.equal(enroll(f,'another','partner').status,1);assert.equal(sha(f.accountFile),hash);
});

test('invalid organization configuration, account data and nonoffline provider fail before marker or database creation',t=>{
  const f=privateWorkspace(t);
  assert.equal(configure('check',f).status,1);assert.equal(configure('organization',f).status,1);assert.deepEqual(fs.readdirSync(f.data),[]);
  fs.writeFileSync(f.accountFile,privateFixture,{mode:0o600});const rejected=configure('organization',f);assert.equal(rejected.status,1);noDisclosure(rejected);assert.deepEqual(fs.readdirSync(f.data),['accounts.json']);
  fs.unlinkSync(f.accountFile);assert.equal(enroll(f,'operator','ops').status,0);
  for(const overrides of [{STATIONPULSE_LLM_PROVIDER:'openai'},{GEMINI_API_KEY:privateFixture},{STATIONPULSE_MODE:'simulation'}]){
    writeConfig(f,overrides);const result=configure('organization',f);assert.equal(result.status,1);noDisclosure(result);assert.deepEqual(fs.readdirSync(f.data),['accounts.json']);
  }
  writeConfig(f);const check=configure('check',f);assert.equal(check.status,0);const info=JSON.parse(check.stdout);assert.equal(info.organization_storage,'new');assert.equal(info.account_file,'validated');assert.equal(info.production_ready,false);assert.deepEqual(fs.readdirSync(f.data),['accounts.json']);
  const direct=run(['src/server/index.js'],{overrides:{STATIONPULSE_MODE:'organization',STATIONPULSE_AUTH_FILE:f.accountFile,STATIONPULSE_DB_PATH:f.database,PORT:'0'}});assert.equal(direct.status,1);assert.match(direct.stderr,/not initialized/);assert.deepEqual(fs.readdirSync(f.data),['accounts.json']);
  assert.equal(configure('demo',f).status,1);assert.equal(configure('start',f).status,1);assert.deepEqual(fs.readdirSync(f.data),['accounts.json']);
});

test('explicit authenticated rehearsal initializes privately, resumes without changing the database, and cannot silently open as demo',async t=>{
  const f=privateWorkspace(t);assert.equal(enroll(f,'operator','ops').status,0);
  await start(f,t);assert.equal(fs.statSync(f.marker).mode&0o777,0o600);assert.equal(fs.statSync(f.database).mode&0o777,0o600);
  const before=sha(f.database);const proof=new DatabaseSync(f.database,{readOnly:true});
  try {assert.equal(proof.prepare('SELECT count(*) n FROM audit_events').get().n,16);assert.deepEqual({...proof.prepare("SELECT seq,event_type,incident_id,actor_role,actor_name,payload_json FROM audit_events WHERE event_type='ORGANIZATION_STORAGE_INITIALIZED'").get()},{seq:16,event_type:'ORGANIZATION_STORAGE_INITIALIZED',incident_id:null,actor_role:'system',actor_name:'Organization Storage',payload_json:'{"mode":"organization","synthetic":true}'});}finally{proof.close();}
  await start(f,t,true);assert.equal(sha(f.database),before);
  const copied=path.join(f.dir,'plain-copy.db');fs.copyFileSync(f.database,copied);const copiedSha=sha(copied);
  for(const args of [['src/server/index.js'],['src/db/seed.js']]){const denied=run(args,{overrides:{STATIONPULSE_DB_PATH:copied,HOST:'127.0.0.1',PORT:'0'}});assert.equal(denied.status,1);assert.match(denied.stderr,/Organization storage provenance/);assert.equal(sha(copied),copiedSha);}
  const movedMarker=path.join(f.dir,'retained-marker.json');fs.renameSync(f.marker,movedMarker);
  try {for(const args of [['src/server/index.js'],['src/db/seed.js']]){const denied=run(args,{overrides:{STATIONPULSE_DB_PATH:f.database,HOST:'127.0.0.1',PORT:'0'}});assert.equal(denied.status,1);assert.match(denied.stderr,/Organization storage provenance/);assert.equal(sha(f.database),before);}assert.equal(configure('organization',f).status,1);}finally{fs.renameSync(movedMarker,f.marker);}
  const check=configure('check',f);assert.equal(check.status,0);assert.equal(JSON.parse(check.stdout).organization_storage,'marked');
  const alias=path.join(f.dir,'alias');fs.symlinkSync(f.data,alias);
  for(const database of [f.database,path.join(alias,'stationpulse.db'),path.join(alias,'new','next.db')]){
    for(const args of [['src/server/index.js'],['scripts/start-demo.mjs'],['src/db/seed.js'],['src/db/seed.js','--reset']]){
      const result=run(args,{overrides:{STATIONPULSE_DB_PATH:database,HOST:'127.0.0.1',PORT:'0'}});assert.equal(result.status,1);assert.match(result.stderr,/Organization database directory/);
    }
  }
  for(const args of [['scripts/start-demo.mjs'],['src/db/seed.js'],['src/db/seed.js','--reset']]){
    const result=run(args,{overrides:{STATIONPULSE_MODE:'organization',STATIONPULSE_AUTH_FILE:f.accountFile,STATIONPULSE_DB_PATH:f.database,HOST:'127.0.0.1',PORT:'0'}});assert.equal(result.status,1);
  }
  assert.equal(sha(f.database),before);assert.equal(fs.existsSync(path.join(f.data,'new')),false);
  fs.unlinkSync(f.database);const markerHash=sha(f.marker);
  for(const action of ['check','organization']){const result=configure(action,f);assert.equal(result.status,1);assert.match(result.stderr,/missing behind its existing storage marker/);}
  const direct=run(['src/server/index.js'],{overrides:{STATIONPULSE_MODE:'organization',STATIONPULSE_AUTH_FILE:f.accountFile,STATIONPULSE_DB_PATH:f.database,HOST:'127.0.0.1',PORT:'0'}});assert.equal(direct.status,1);assert.match(direct.stderr,/missing behind its existing storage marker/);
  assert.equal(sha(f.marker),markerHash);assert.equal(fs.existsSync(f.database),false);
  const empty=run(['--input-type=module','-e','process.umask(0o077); const {initDatabase}=await import("./src/db/database.js"); initDatabase(process.argv[1]).close();',f.database]);
  assert.equal(empty.status,0);const emptyHash=sha(f.database);
  const unpopulated=configure('organization',f);assert.equal(unpopulated.status,1);assert.match(unpopulated.stderr,/unpopulated behind its existing storage marker/);
  assert.equal(sha(f.database),emptyHash);assert.equal(sha(f.marker),markerHash);
});
