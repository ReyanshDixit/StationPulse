import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';

test('battery-track simulation exercises allocation, no-match, fair dispute and retained quarantine over local HTTP',()=>{
  const result=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning','scripts/simulate-battery-tracks.mjs','--json'],{cwd:new URL('..',import.meta.url),encoding:'utf8',timeout:20000,maxBuffer:1024*1024});
  assert.equal(result.status,0,result.stderr);const report=JSON.parse(result.stdout);
  assert.equal(report.ok,true);assert.ok(report.allocation.estimated_range_km>=report.allocation.requested_trip_km);assert.equal(report.allocation.idempotent_replay,true);assert.equal(report.allocation.no_suitable,'NO_MATCH');assert.equal(report.custody.mismatch_caught,true);assert.ok(report.custody.evidence_count);assert.equal(report.custody.response_recorded,true);assert.equal(report.custody.premature_closure_denied,true);assert.equal(report.custody.case_status,'CLOSED');assert.equal(report.custody.final_stock_status,'QUARANTINE');assert.equal(report.audit_chain.valid,true);assert.equal(report.audit_chain.semantic_history,true);
});
