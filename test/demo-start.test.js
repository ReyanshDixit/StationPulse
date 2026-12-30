import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { initDatabase, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';

const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
async function until(probe, timeout=8000) {
  const deadline=Date.now()+timeout;
  while(Date.now()<deadline) {const value=await probe();if(value)return value;await pause(25);}
  throw new Error('Timed out waiting for isolated demo process');
}

test('demo command creates a fresh retained offline generation and never changes original data', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'stationpulse-demo-start-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const original=path.join(dir,'original.db');
  const prior=initDatabase(original);seedDatabase(prior);const priorHead=verifyAuditChain(prior).head_hash;prior.close();
  const priorSha=sha(original);
  const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning','scripts/start-demo.mjs'], {
    env:{...process.env,HOST:'127.0.0.1',PORT:'0',STATIONPULSE_DB_PATH:original,STATIONPULSE_LLM_PROVIDER:'openai',OPENAI_API_KEY:['FIXTURE','NOT_A_KEY'].join('_'),GEMINI_API_KEY:''},stdio:['ignore','pipe','pipe'],
  });
  let stdout='',stderr='',exited=false;
  child.stdout.on('data',bytes=>{stdout+=bytes.toString();if(stdout.length>64000)child.kill('SIGTERM');});
  child.stderr.on('data',bytes=>{stderr+=bytes.toString();if(stderr.length>64000)child.kill('SIGTERM');});
  const exit=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>{exited=true;resolve({code,signal});});});
  try {
    const url=await until(async()=>{if(exited)throw Error('Demo server stopped before readiness');return stdout.match(/URL\s+: (http:\/\/127\.0\.0\.1:\d+)/)?.[1];});
    const generation=stdout.match(/New simulation database: (.+)\n/)?.[1];
    assert.ok(generation);
    assert.notEqual(generation,original);
    assert.equal(fs.realpathSync(path.dirname(path.dirname(generation))),fs.realpathSync(dir));
    assert.equal(fs.existsSync(generation),true);
    const ready=await fetch(url+'/api/ready');assert.equal(ready.status,200);assert.equal((await ready.json()).data.audit_chain.valid,true);
    const health=await fetch(url+'/api/health');assert.equal((await health.json()).data.engine,'deterministic-fallback');
    const incidents=await fetch(url+'/api/incidents');assert.equal((await incidents.json()).data.length,3);
    assert.equal(sha(original),priorSha);
    assert.equal(stdout.includes('FIXTURE_NOT_A_KEY'),false);
    assert.equal(stderr.includes('FIXTURE_NOT_A_KEY'),false);
    child.kill('SIGTERM');await until(()=>exited,7000);
    assert.equal((await exit).code,0);
    const saved=new DatabaseSync(generation,{readOnly:true});
    try {assert.equal(verifyAuditChain(saved).valid,true);assert.equal(verifyAuditHistory(saved).valid,true);}finally{saved.close();}
    const unchanged=new DatabaseSync(original,{readOnly:true});
    try {assert.equal(verifyAuditChain(unchanged).head_hash,priorHead);}finally{unchanged.close();}
  } finally {
    if(!exited){child.kill('SIGKILL');await exit.catch(()=>{});}
  }
});

test('demo launch rejects a non-loopback host before creating a generation', t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'stationpulse-demo-bind-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const result=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning','scripts/start-demo.mjs'],{env:{...process.env,HOST:'0.0.0.0',PORT:'0',STATIONPULSE_DB_PATH:path.join(dir,'original.db')},encoding:'utf8',timeout:5000});
  assert.notEqual(result.status,0);
  assert.match(result.stderr,/must bind/i);
  assert.deepEqual(fs.readdirSync(dir),[]);
});
