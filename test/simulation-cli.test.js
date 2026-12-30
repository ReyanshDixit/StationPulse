import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { initDatabase, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';

const repository = fileURLToPath(new URL('../', import.meta.url));
const script = path.join(repository, 'scripts', 'simulate.js');
const fixture = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-sim-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const run = (args, env={}, extraNodeArgs=[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...extraNodeArgs, script, ...args], { cwd: repository, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000, maxBuffer: 1024*1024 });
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function parseSuccess(result) {
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const data = JSON.parse(result.stdout);
  assert.equal(data.ok, true);
  assert.equal(data.mode, 'simulation');
  assert.equal(data.provider, 'none');
  assert.equal(data.isolated_db, 'temporary-cleaned');
  assert.ok(Number.isFinite(data.duration_ms) && data.duration_ms >= 0);
  return data;
}

function assertScenarios(data) {
  const {guided_resolution:g,safety_escalation:s,verification_recovery:v,duplicate_dedup:d} = data.scenarios;
  assert.deepEqual(Object.keys(data.scenarios), ['guided_resolution','safety_escalation','verification_recovery','duplicate_dedup']);
  assert.equal(g.incident, 'INC-1001');assert.equal(g.final_state,'CLOSED');assert.equal(g.bay_b2_status,'AVAILABLE');
  assert.equal(g.verification_mode,'AUTO');assert.equal(g.verification_fresh,true);assert.equal(g.verification_simulated,true);
  for (const key of ['premature_close_blocked','agent_confirm_rejected','missing_attestation_rejected','exact_human_confirmation']) assert.equal(g[key], true);
  assert.equal(s.priority,'P1_SAFETY');assert.equal(s.initial_handoff_status,'DRAFT');assert.equal(s.auto_dispatched,false);assert.equal(s.agent_assignment_rejected,true);assert.equal(s.locked_check_rejected,true);
  assert.equal(s.assigned_state,'TECH_ASSIGNED');assert.equal(s.assigned_technician,'Arjun Mehta');assert.equal(s.safety_locked,true);assert.equal(s.bay_status,'LOCKED_SAFETY');
  for (const key of ['failed_check_blocked_close','stale_check_blocked_close','stale_review_rejected','qualifying_repair_recorded','verification_fresh','fresh_after_repair','human_confirmation_required']) assert.equal(v[key],true);
  assert.equal(v.incident,'INC-1003');assert.equal(v.final_state,'CLOSED');assert.equal(v.verification_mode,'AUTO');assert.equal(v.bay_b1_status,'AVAILABLE');
  assert.equal(d.matched_incident,'INC-1002');assert.equal(d.duplicate_flag,true);assert.equal(d.incident_count_unchanged,true);assert.equal(d.state_unchanged,true);assert.equal(d.safety_lock_preserved,true);assert.ok(d.duplicate_count>=1);
  for(const item of [g,v]) {assert.equal(Object.keys(item.closure_predicates).length,7);assert.ok(Object.values(item.closure_predicates).every(value=>value===true));}
  assert.ok(Number.isFinite(g.sim_time_to_restore_min)&&g.sim_time_to_restore_min>0);assert.ok(Number.isFinite(v.sim_time_to_restore_min)&&v.sim_time_to_restore_min>0);
  assert.equal(data.audit_chain.valid,true);assert.equal(data.audit_chain.hash_valid,true);assert.equal(data.audit_chain.semantic_history.valid,true);
  assert.equal(data.audit_chain.semantic_history.total_incidents,4);assert.ok(Number.isInteger(data.audit_chain.total_events)&&data.audit_chain.total_events>=40);
  assert.match(data.audit_chain.head_hash,/^[a-f0-9]{64}$/);
  assert.deepEqual(data.audit_chain.replayed_states,[{code:'INC-1001',state:'CLOSED'},{code:'INC-1002',state:'ESCALATED'},{code:'INC-1003',state:'CLOSED'},{code:s.incident,state:'TECH_ASSIGNED'}]);
}

test('pure JSON isolated simulation proves every required scenario and blocks all external fetches even with configured keys',t=>{
  const dir=fixture(t), guard=path.join(dir,'offline-guard.mjs');
  fs.writeFileSync(guard,`const original=globalThis.fetch;let externalAttempts=0;globalThis.fetch=(url,options)=>{const target=new URL(url);if(target.protocol!=='http:'||target.hostname!=='127.0.0.1'){externalAttempts++;throw Error('External fetch forbidden by fixture');}return original(url,options);};process.on('exit',()=>{if(externalAttempts)process.exitCode=7;});`);
  const result=run(['--json'],{TMPDIR:dir,STATIONPULSE_LLM_PROVIDER:'gemini',OPENAI_API_KEY:'FIXTURE_SIMULATION_OPENAI',GEMINI_API_KEY:'FIXTURE_SIMULATION_GEMINI'},['--import',guard]);
  const data=parseSuccess(result);assertScenarios(data);
  assert.doesNotMatch(result.stdout,/FIXTURE_SIMULATION|stationpulse-sim-test-|stationpulse-sim-/);
  assert.deepEqual(fs.readdirSync(dir),['offline-guard.mjs']);
});

test('repeat runs retain semantic outcomes while preserving the configured original SQLite generation',t=>{
  const dir=fixture(t), original=path.join(dir,'original.db');
  const db=initDatabase(original);seedDatabase(db);const originalAudit=verifyAuditChain(db);const history=verifyAuditHistory(db);db.close();
  const originalFiles=fs.readdirSync(dir).sort();const before=Object.fromEntries(originalFiles.map(name=>[name,digest(path.join(dir,name))]));
  const outcomes=[];
  for(let attempt=0;attempt<3;attempt++){
    const data=parseSuccess(run(['--json'],{TMPDIR:dir,STATIONPULSE_DB_PATH:original,STATIONPULSE_LLM_PROVIDER:'openai',OPENAI_API_KEY:'FIXTURE_SIMULATION_OPENAI'}));assertScenarios(data);
    const stable=structuredClone(data.scenarios);delete stable.guided_resolution.sim_time_to_restore_min;delete stable.verification_recovery.sim_time_to_restore_min;
    outcomes.push({scenarios:stable,replayed_states:data.audit_chain.replayed_states,total_events:data.audit_chain.total_events});
    assert.deepEqual(fs.readdirSync(dir).sort(),originalFiles);
    assert.deepEqual(Object.fromEntries(originalFiles.map(name=>[name,digest(path.join(dir,name))])),before);
  }
  assert.deepEqual(outcomes[0],outcomes[1]);assert.deepEqual(outcomes[1],outcomes[2]);
  const reopened=initDatabase(original);
  assert.equal(verifyAuditChain(reopened).head_hash,originalAudit.head_hash);assert.equal(verifyAuditChain(reopened).total_events,originalAudit.total_events);assert.deepEqual(verifyAuditHistory(reopened),history);reopened.close();
});

test('invalid CLI arguments and failed configuration exit nonzero without leaving a temporary generation', t=>{
  const dir=fixture(t);
  const help=run(['--help'],{TMPDIR:dir});assert.equal(help.status,0);assert.match(help.stdout,/Usage:/);
  const invalid=run(['--json','--unknown'],{TMPDIR:dir});assert.equal(invalid.status,2);assert.equal(invalid.stdout,'');assert.match(invalid.stderr,/Usage:/);
  const failed=run(['--json'],{TMPDIR:dir,MAX_TELEMETRY_AGE_MS:'0'});assert.equal(failed.status,1);assert.equal(JSON.parse(failed.stdout).ok,false);assert.match(failed.stderr,/Simulation FAILED:/);
  assert.deepEqual(fs.readdirSync(dir),[]);
});
