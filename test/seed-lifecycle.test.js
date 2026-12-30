import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CONFIG } from '../src/config.js';
import { initDatabase, appendAuditEvent, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase, createFreshDemoGeneration } from '../src/db/seed.js';
import { evaluateVerificationCheckRecord, evaluateVerificationGate, evaluateClosureGate } from '../src/domain/closure-gate.js';

const reference=Date.parse('2026-01-01T12:00:00.000Z');
const tables=['stations','bays','batteries','telemetry_snapshots','incidents','evidence','check_executions','verification_checks','human_confirmations','handoffs','agent_runs','tool_invocations','audit_events'];
const snapshot=db=>Object.fromEntries(tables.map(table=>[table,db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
const empty=db=>tables.every(table=>db.prepare(`SELECT count(*) n FROM ${table}`).get().n===0);
const fixture=t=>{const db=initDatabase(':memory:');t.after(()=>db.close());return db;};
const directory=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'stationpulse-seed-fixture-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};
const integrity=db=>verifyAuditChain(db).valid&&verifyAuditHistory(db).valid;
const checksum=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function runNpm(command,dbPath,args=[]){
  const result=spawnSync('npm',['run',command,'--silent',...(args.length?['--',...args]:[])],{cwd:path.resolve(import.meta.dirname,'..'),env:{...process.env,STATIONPULSE_DB_PATH:dbPath,STATIONPULSE_LLM_PROVIDER:'none',OPENAI_API_KEY:'',GEMINI_API_KEY:''},encoding:'utf8',timeout:10000});
  assert.ifError(result.error);
  return result;
}

test('fixed reference seeding reproduces all three synthetic scenarios and deterministic audit hashes',t=>{
  const one=fixture(t),two=fixture(t);
  const first=seedDatabase(one,{now:reference}),second=seedDatabase(two,{now:reference});
  assert.deepEqual(first,second);
  assert.deepEqual(snapshot(one),snapshot(two));
  assert.equal(first.seeded,true);assert.equal(first.stations,5);assert.equal(first.incidents,3);assert.equal(first.audit_events,15);
  const inc=one.prepare('SELECT * FROM incidents WHERE code=?');
  assert.equal(inc.get('INC-1001').state,'GUIDED_CHECKS');
  assert.equal(inc.get('INC-1001').safety_locked,0);
  assert.equal(inc.get('INC-1002').state,'ESCALATED');
  assert.equal(inc.get('INC-1002').safety_locked,1);
  assert.equal(one.prepare("SELECT status FROM handoffs WHERE id='ho_seed_1002'").get().status,'DRAFT');
  const failed=inc.get('INC-1003');
  assert.equal(failed.state,'IN_REPAIR');
  const checks=one.prepare('SELECT * FROM verification_checks WHERE incident_id=? ORDER BY rowid').all(failed.id);
  assert.equal(checks[0].result,'PASS');assert.equal(checks[1].result,'FAIL');
  assert.equal(evaluateVerificationCheckRecord(checks[0],{nowMs:reference}).fresh,false);
  assert.equal(evaluateVerificationCheckRecord(checks[1],{nowMs:reference}).fresh,true);
  assert.equal(evaluateVerificationGate(one,failed,{nowMs:reference}).allowed,false);
  assert.equal(evaluateClosureGate(one,failed,{nowMs:reference}).allowed,false);
  assert.equal(integrity(one),true);assert.equal(integrity(two),true);
  assert.equal(verifyAuditChain(one).head_hash,first.audit_head_hash);
});

test('injected late seed failure rolls back every domain and audit row and can retry cleanly',t=>{
  const db=fixture(t);
  db.exec("CREATE TRIGGER fixture_seed_failure BEFORE INSERT ON audit_events WHEN NEW.event_type='VERIFICATION_FAILED' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  assert.throws(()=>seedDatabase(db,{now:reference}),/fixture failure/);
  assert.equal(empty(db),true);assert.equal(verifyAuditChain(db).total_events,0);assert.equal(integrity(db),true);
  db.exec('DROP TRIGGER fixture_seed_failure');
  const recovered=seedDatabase(db,{now:reference});
  assert.equal(recovered.seeded,true);assert.equal(recovered.audit_events,15);assert.equal(integrity(db),true);
});

test('idempotent skip preserves an existing valid generation exactly even after later events or a changed reference time',t=>{
  const db=fixture(t);seedDatabase(db,{now:reference});
  appendAuditEvent(db,{eventType:'SYNTHETIC_FIXTURE_EVENT',actorRole:'system',actorName:'Synthetic fixture',createdAt:new Date(reference+1000).toISOString()});
  const old=snapshot(db),chain=verifyAuditChain(db);
  const result=seedDatabase(db,{now:reference+86400000});
  assert.equal(result.seeded,false);assert.equal(result.reason,'already_populated');assert.equal(result.audit_events,16);assert.equal(result.audit_head_hash,chain.head_hash);
  assert.deepEqual(snapshot(db),old);
  assert.throws(()=>seedDatabase(db,{now:reference,skipIfPopulated:false}),/Refusing to replace/);
  assert.deepEqual(snapshot(db),old);assert.equal(integrity(db),true);
});

test('partial or invalid populated generations are refused without changing the stored rows',t=>{
  const partial=fixture(t);
  partial.prepare("INSERT INTO stations(id,name,area,city,lat,lng,total_bays,updated_at) VALUES('fixture-only','Synthetic fixture','Synthetic area','Synthetic city',0,0,1,?)").run(new Date(reference).toISOString());
  const original=snapshot(partial);
  assert.throws(()=>seedDatabase(partial,{now:reference}),/partial or invalid/);assert.deepEqual(snapshot(partial),original);
  const invalid=fixture(t);seedDatabase(invalid,{now:reference});
  invalid.prepare("UPDATE incidents SET state='VERIFYING' WHERE id='inc_seed_1001'").run();
  const bad=snapshot(invalid);
  assert.equal(verifyAuditChain(invalid).valid,true);assert.equal(verifyAuditHistory(invalid).valid,false);
  assert.throws(()=>seedDatabase(invalid,{now:reference}),/partial or invalid/);assert.deepEqual(snapshot(invalid),bad);
  const missing=fixture(t);seedDatabase(missing,{now:reference});
  missing.prepare("DELETE FROM evidence WHERE id='ev_1003_repair'").run();
  const incomplete=snapshot(missing);
  assert.equal(integrity(missing),true);
  assert.throws(()=>seedDatabase(missing,{now:reference}),/partial or invalid/);assert.deepEqual(snapshot(missing),incomplete);
});

test('actual npm seed and reset commands create independent sibling generation and preserve prior file bytes',t=>{
  const dir=directory(t),oldFile=path.join(dir,'original.db');
  const created=runNpm('seed',oldFile);
  assert.equal(created.status,0,created.stderr);
  const seeded=JSON.parse(created.stdout);assert.equal(seeded.seeded,true);assert.equal(seeded.db_path,oldFile);
  const previous=initDatabase(oldFile);
  appendAuditEvent(previous,{eventType:'SYNTHETIC_RETAINED',actorRole:'system',actorName:'Synthetic fixture'});
  const oldRows=snapshot(previous),oldHead=verifyAuditChain(previous).head_hash;previous.close();
  const oldHash=checksum(oldFile);
  const skip=runNpm('seed',oldFile);assert.equal(skip.status,0,skip.stderr);assert.equal(JSON.parse(skip.stdout).seeded,false);
  const beforeReset=checksum(oldFile);
  assert.equal(beforeReset,oldHash);
  const reset=runNpm('reset',oldFile);assert.equal(reset.status,0,reset.stderr);
  const fresh=JSON.parse(reset.stdout);
  assert.equal(fresh.ok,true);assert.equal(fresh.mode,'reset+seed');assert.equal(fresh.previous_db_path,fs.realpathSync(oldFile));assert.equal(fresh.previous_db_exists,true);assert.equal(fresh.previous_audit_status,'not_opened');assert.equal(fresh.history_preserved,true);
  assert.equal(path.dirname(path.dirname(fresh.db_path)),fs.realpathSync(dir));assert.match(fresh.generation_id,/^stationpulse-generation-/);assert.equal(path.basename(fresh.db_path),'stationpulse.db');assert.notEqual(fresh.db_path,oldFile);assert.equal(checksum(oldFile),beforeReset);
  const reopened=initDatabase(oldFile),newDb=initDatabase(fresh.db_path);
  try {
    assert.deepEqual(snapshot(reopened),oldRows);assert.equal(verifyAuditChain(reopened).head_hash,oldHead);
    assert.equal(integrity(reopened),true);assert.equal(integrity(newDb),true);assert.equal(verifyAuditChain(newDb).head_hash,fresh.audit_head_hash);assert.equal(verifyAuditChain(newDb).total_events,15);
  }finally {reopened.close();newDb.close();}
  const next=runNpm('reset',oldFile);assert.equal(next.status,0,next.stderr);assert.notEqual(JSON.parse(next.stdout).db_path,fresh.db_path);assert.equal(checksum(oldFile),beforeReset);
});

test('CLI seed refuses incomplete old database; explicit new generation retains corrupt original and never opens it',t=>{
  const dir=directory(t),partialFile=path.join(dir,'partial.db');
  const db=initDatabase(partialFile);db.prepare("INSERT INTO stations(id,name,area,city,lat,lng,total_bays,updated_at) VALUES('fixture-only','Synthetic fixture','Synthetic area','Synthetic city',0,0,1,?)").run(new Date(reference).toISOString());const rows=snapshot(db);db.close();
  const refused=runNpm('seed',partialFile);assert.notEqual(refused.status,0);assert.match(refused.stderr,/partial or invalid/);
  const prior=initDatabase(partialFile);try {assert.deepEqual(snapshot(prior),rows);}finally{prior.close();}
  const corrupt=path.join(dir,'corrupt.db');fs.writeFileSync(corrupt,'synthetic invalid SQLite fixture');const original=checksum(corrupt);
  const fresh=createFreshDemoGeneration(corrupt,{now:reference});assert.equal(fresh.previous_audit_status,'not_opened');assert.equal(checksum(corrupt),original);
  const newDb=initDatabase(fresh.db_path);try{assert.equal(integrity(newDb),true);}finally{newDb.close();}
  const link=path.join(dir,'alias.db');fs.symlinkSync(corrupt,link);assert.throws(()=>createFreshDemoGeneration(link,{now:reference}),/ordinary database file/);assert.equal(checksum(corrupt),original);
  const absent=path.join(dir,'absent.db');const created=createFreshDemoGeneration(absent,{now:reference});assert.equal(created.previous_db_exists,false);assert.equal(created.previous_audit_status,'not_present');assert.equal(fs.existsSync(absent),false);
});

test('invalid reference time and explicit seed event identifiers fail closed before writing',t=>{
  const db=fixture(t);
  for(const now of [NaN,Infinity,1.5,'2026-01-01'])assert.throws(()=>seedDatabase(db,{now}),/reference time/);
  assert.equal(empty(db),true);
  assert.throws(()=>appendAuditEvent(db,{eventId:'invalid|id',eventType:'FIXTURE',actorRole:'system',actorName:'Synthetic fixture'}),/Invalid audit event identifier/);
  assert.equal(empty(db),true);
  const event=appendAuditEvent(db,{eventType:'SYNTHETIC_FIXTURE',actorRole:'system',actorName:'Synthetic fixture'});
  assert.match(event.event_id,/^evt_[a-f0-9]{12}$/);assert.equal(verifyAuditChain(db).valid,true);
});


test('CLI rejects unknown or repeated flags before creating any configured database',t=>{
  const dir=directory(t),absent=path.join(dir,'not-created.db');
  for(const [command,args] of [['seed',['--unknown']],['reset',['--reset']],['seed',['--reset','--unknown']]]){
    const result=runNpm(command,absent,args);
    assert.notEqual(result.status,0);assert.match(result.stderr,/Usage:/);assert.equal(fs.existsSync(absent),false);
    assert.equal(fs.readdirSync(dir).length,0);
  }
});


test('initialization failure closes the new handle and retains failed generation directory and prior bytes',t=>{
  const dir=directory(t),old=path.join(dir,'unmodified.db');
  fs.writeFileSync(old,'synthetic pre-existing corrupt fixture');const before=checksum(old);
  const originalSchema=CONFIG.SCHEMA_PATH,originalClose=DatabaseSync.prototype.close;
  const close=t.mock.method(DatabaseSync.prototype,'close',function(){return originalClose.call(this);});
  CONFIG.SCHEMA_PATH=path.join(dir,'missing-schema.sql');
  try {
    assert.throws(()=>createFreshDemoGeneration(old,{now:reference}),/directory is retained for inspection/);
    assert.equal(close.mock.callCount(),1);
  }finally {CONFIG.SCHEMA_PATH=originalSchema;}
  assert.equal(checksum(old),before);
  const retained=fs.readdirSync(dir,{withFileTypes:true}).filter(entry=>entry.isDirectory()&&entry.name.startsWith('stationpulse-generation-'));
  assert.equal(retained.length,1);
  assert.ok(fs.existsSync(path.join(dir,retained[0].name,'stationpulse.db')));
});


test('unrelated or partial SQLite schema and file symlinks fail read-only preflight before actual seed/start writes',t=>{
  const dir=directory(t);
  for(const [name,ddl] of [['unrelated',"CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES ('synthetic untouched fixture')"],['partial',"CREATE TABLE stations(id TEXT PRIMARY KEY); INSERT INTO stations VALUES ('synthetic untouched fixture')"]]){
    const file=path.join(dir,name+'.db'),db=new DatabaseSync(file);db.exec(ddl);db.close();const hash=checksum(file);
    for(const command of ['seed','start']){
      const refused=runNpm(command,file);assert.notEqual(refused.status,0,refused.stderr);assert.match(refused.stderr,/partial or invalid|unrelated schema/);assert.equal(checksum(file),hash);
      const ro=new DatabaseSync(file,{readOnly:true});try{assert.equal(ro.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().n,1);}finally{ro.close();}
    }
  }
  const link=path.join(dir,'alias.db'),target=path.join(dir,'unrelated.db');fs.symlinkSync(target,link);const hash=checksum(target);
  for(const command of ['seed','start']){const refused=runNpm(command,link);assert.notEqual(refused.status,0);assert.match(refused.stderr,/ordinary database file/);assert.equal(checksum(target),hash);}
});


test('direct seed and configured hardlink/empty database aliases without app ownership are denied',t=>{
  const db=fixture(t);db.exec("CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES ('synthetic untouched fixture')");
  const before=snapshot(db);assert.throws(()=>seedDatabase(db,{now:reference}),/unrelated tables/);assert.deepEqual(snapshot(db),before);assert.equal(db.prepare('SELECT value FROM sentinel').get().value,'synthetic untouched fixture');
  const dir=directory(t),target=path.join(dir,'owned.db');
  const owned=initDatabase(target);seedDatabase(owned,{now:reference});owned.close();const original=checksum(target);
  const hardlink=path.join(dir,'hardlink.db');fs.linkSync(target,hardlink);
  for(const command of ['seed','start']){const refused=runNpm(command,hardlink);assert.notEqual(refused.status,0);assert.match(refused.stderr,/one link/);assert.equal(checksum(target),original);}
  const emptyFile=path.join(dir,'empty.db');fs.writeFileSync(emptyFile,'');const emptyHash=checksum(emptyFile);
  for(const command of ['seed','start']){const refused=runNpm(command,emptyFile);assert.notEqual(refused.status,0);assert.match(refused.stderr,/partial or invalid|unrelated schema/);assert.equal(checksum(emptyFile),emptyHash);}
  const complete=path.join(dir,'complete-empty-app.db'),emptyApp=initDatabase(complete);emptyApp.close();
  const accepted=runNpm('seed',complete);assert.equal(accepted.status,0,accepted.stderr);assert.equal(JSON.parse(accepted.stdout).seeded,true);
});
