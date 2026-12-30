import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { initDatabase, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { createFreshDemoGeneration, generationBase, retainedGenerationCount, GENERATION_LIMIT } from '../src/db/seed.js';
import { createGenerationManager } from '../src/server/generation.js';

const fixture=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'stationpulse-retention-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return fs.realpathSync(dir);};
const digest=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const rotate=file=>{
  const db=initDatabase(file),previous=verifyAuditChain(db).head_hash;
  const manager=createGenerationManager({db,dbPath:file});
  try {const result=manager.rotate(db,1);assert.equal(result.previous_audit_head,previous);manager.release(db);return result;}
  finally {manager.closeOwned();}
};

test('CLI fresh generations and server rotations remain siblings after resume and preserve old audit and bytes',t=>{
  const home=fixture(t),first=createFreshDemoGeneration(path.join(home,'original.db'));
  const originalHash=digest(first.db_path),originalHead=first.audit_head_hash;
  const cliNext=createFreshDemoGeneration(first.db_path);
  assert.equal(path.dirname(path.dirname(cliNext.db_path)),home);
  assert.equal(cliNext.previous_db_path,first.db_path);
  const httpNext=rotate(cliNext.db_path);
  const nextPath=path.join(home,httpNext.generation_id,'stationpulse.db');
  assert.ok(fs.existsSync(nextPath));
  assert.equal(fs.readdirSync(path.dirname(cliNext.db_path)).some(name=>name.startsWith('stationpulse-generation-')),false);
  assert.equal(retainedGenerationCount(home),3);
  assert.equal(digest(first.db_path),originalHash);
  const original=initDatabase(first.db_path),next=initDatabase(nextPath);
  try {assert.equal(verifyAuditChain(original).head_hash,originalHead);assert.equal(verifyAuditChain(next).valid,true);assert.equal(verifyAuditHistory(next).valid,true);}
  finally {original.close();next.close();}
});

test('retention includes legacy nested private generations and cannot be bypassed by resuming a descendant',t=>{
  const home=fixture(t),first=createFreshDemoGeneration(path.join(home,'original.db'));
  const legacyDir=fs.mkdtempSync(path.join(path.dirname(first.db_path),'stationpulse-generation-'));
  fs.chmodSync(legacyDir,0o700);
  const legacyFile=path.join(legacyDir,'stationpulse.db');fs.copyFileSync(first.db_path,legacyFile);fs.chmodSync(legacyFile,0o600);
  assert.equal(generationBase(legacyFile),home);
  assert.equal(retainedGenerationCount(home),2);
  for(let i=2;i<GENERATION_LIMIT;i++)fs.mkdtempSync(path.join(home,'stationpulse-generation-'));
  assert.equal(retainedGenerationCount(home),GENERATION_LIMIT);
  const before=digest(legacyFile);
  assert.throws(()=>createFreshDemoGeneration(legacyFile),/retention limit/);
  assert.throws(()=>rotate(legacyFile),err=>err.code==='RESET_GENERATION_LIMIT');
  assert.equal(digest(legacyFile),before);
  assert.equal(retainedGenerationCount(home),GENERATION_LIMIT);
});

test('arbitrary path, non-generation filename and file symlink cannot broaden the generation boundary',t=>{
  const home=fixture(t),ordinary=path.join(home,'workspace');fs.mkdirSync(ordinary);
  assert.equal(generationBase(path.join(ordinary,'stationpulse.db')),ordinary);
  const lookalike=path.join(home,'stationpulse-generation-invented');fs.mkdirSync(lookalike);
  assert.equal(generationBase(path.join(lookalike,'stationpulse.db')),lookalike);
  const first=createFreshDemoGeneration(path.join(home,'original.db'));
  assert.equal(generationBase(path.join(path.dirname(first.db_path),'another.db')),path.dirname(first.db_path));
  const aliasDir=fs.mkdtempSync(path.join(home,'stationpulse-generation-'));fs.chmodSync(aliasDir,0o700);
  fs.symlinkSync(first.db_path,path.join(aliasDir,'stationpulse.db'));
  assert.equal(generationBase(path.join(aliasDir,'stationpulse.db')),aliasDir);
  assert.throws(()=>createFreshDemoGeneration(path.join(aliasDir,'stationpulse.db')),/ordinary database file/);
});
