import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (key.startsWith('STATIONPULSE_') || ['HOST','PORT','OPENAI_API_KEY','GEMINI_API_KEY','NODE_OPTIONS','MAX_TELEMETRY_AGE_MS','MAX_VERIFICATION_CHECK_AGE_MS','DUPLICATE_REPORT_WINDOW_MS'].includes(key)) delete env[key];
}
Object.assign(env, { STATIONPULSE_MODE:'simulation', STATIONPULSE_AUTH_FILE:'', STATIONPULSE_LLM_PROVIDER:'none', OPENAI_API_KEY:'', GEMINI_API_KEY:'' });
const timeout = 120000;
const checks = [];
const start = performance.now();
const bounded = (command,args,limit=timeout) => spawnSync(command,args,{cwd:root,env,encoding:'utf8',timeout:limit,maxBuffer:4*1024*1024,stdio:['ignore','pipe','pipe']});
const node = (args,limit) => bounded(process.execPath,['--disable-warning=ExperimentalWarning',...args],limit);
const git = args => bounded('git',args,15000);
const requireValue = (condition,message) => { if(!condition)throw new Error(message); };
const successful = result => { requireValue(result.status===0,'command failed or timed out');return result.stdout; };
const measure = (name,action) => {
  const before=performance.now();
  try { const evidence=action();checks.push({name,status:'PASS',duration_ms:Math.round(performance.now()-before),evidence}); }
  catch(error){checks.push({name,status:'FAIL',duration_ms:Math.round(performance.now()-before),reason:error.message});}
};
const unverified=(name,reason)=>checks.push({name,status:'UNVERIFIED',reason});

if(process.argv.length!==2){console.error('Usage: CHROMIUM_BIN=/path/to/chromium node scripts/verify-release.mjs');process.exit(2);}
let files=[],sha=null;
measure('git_snapshot',()=>{
  sha=successful(git(['rev-parse','HEAD'])).trim();
  files=successful(git(['ls-files','-z'])).split('\0').filter(Boolean).sort();
  requireValue(files.length>0,'no tracked release files');
  requireValue(successful(git(['status','--porcelain'])).trim()==='', 'working tree is not clean; verify a committed candidate');
  successful(git(['diff','--check','HEAD^','HEAD']));
  return {commit:sha,tracked_files:files.length,clean:true};
});
measure('javascript_syntax',()=>{
  const sources=files.filter(file=>/^(src|public\/js|scripts|test)\/.*\.(?:js|mjs)$/.test(file));
  requireValue(sources.length>0,'no tracked JavaScript');
  for(const file of sources) requireValue(node(['--check',file],10000).status===0,`syntax check failed: ${file}`);
  return {checked:sources.length};
});
measure('offline_tests',()=>{
  const tests=files.filter(file=>/^test\/[^/]+\.test\.js$/.test(file));
  requireValue(tests.length>0,'no tracked test files');
  const output=successful(node(['--test',...tests]));
  const count=key=>Number(output.match(new RegExp('(?:^|\\n)[#ℹ] '+key+' (\\d+)(?:\\r?\\n|$)'))?.[1]);
  const result={files:tests.length,total:count('tests'),passed:count('pass'),failed:count('fail'),skipped:count('skipped')};
  requireValue(result.total>0&&result.total===result.passed&&result.failed===0&&result.skipped===0,'test summary missing or contains failures/skips');
  return result;
});
measure('recovery_audit',()=>{
  const report=JSON.parse(successful(node(['scripts/simulate.js','--json'])));
  const chain=report.audit_chain;
  requireValue(report.ok===true&&chain.valid===true&&chain.hash_valid===true&&chain.semantic_history.valid===true&&chain.semantic_history.total_incidents===4,'isolated simulation or semantic audit failed');
  requireValue(chain.replayed_states.map(item=>item.state).join(',')==='CLOSED,ESCALATED,CLOSED,TECH_ASSIGNED','scenario outcomes changed');
  return {audit_events:chain.total_events,semantic_histories:chain.semantic_history.total_incidents,states:chain.replayed_states};
});
measure('battery_track_workflows',()=>{
  const report=JSON.parse(successful(node(['scripts/simulate-battery-tracks.mjs','--json'])));
  requireValue(report.ok===true&&report.allocation.estimated_range_km>=report.allocation.requested_trip_km&&report.allocation.idempotent_replay===true&&report.allocation.no_suitable==='NO_MATCH'&&report.custody.mismatch_caught===true&&report.custody.evidence_count>0&&report.custody.response_recorded===true&&report.custody.premature_closure_denied===true&&report.custody.case_status==='CLOSED'&&report.custody.final_stock_status!=='READY'&&report.audit_chain.valid===true&&report.audit_chain.semantic_history===true,'battery allocation or custody demonstration failed');
  return {allocation:report.allocation,custody:report.custody,audit_chain:report.audit_chain};
});
measure('bounded_capacity',()=>{
  const report=JSON.parse(successful(node(['scripts/benchmark-capacity.mjs']))),model=report.sameKeyModel,http=report.httpBurst;
  requireValue(model.attempts===40000&&model.executions===1&&model.pendingBeforeRelease<=17&&http.attempts===256&&http.outcomes['201']===30&&http.outcomes['429']===226&&http.committedMutations===1&&http.auditValid===true,'bounded capacity invariant failed');
  return {logical_attempts:model.attempts,retained_pending:model.pendingBeforeRelease,local_http_attempts:http.attempts,outcomes:http.outcomes,mutation_count:http.committedMutations,audit_valid:http.auditValid};
});
measure('configuration_and_dependency_review',()=>{
  const template=fs.readFileSync(path.join(root,'.env.example'),'utf8');
  requireValue(/^OPENAI_API_KEY=$/m.test(template)&&/^GEMINI_API_KEY=$/m.test(template)&&/^STATIONPULSE_AUTH_FILE=$/m.test(template),'example credentials must be blank');
  const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
  const direct=['dependencies','devDependencies','optionalDependencies','peerDependencies'].reduce((count,key)=>count+Object.keys(pkg[key]||{}).length,0);
  requireValue(direct===0,'dependency surface changed; perform separate dependency audit');
  const result=JSON.parse(successful(node(['scripts/configured.mjs','check','--config-file','.env.example'])));
  requireValue(result.ok===true&&result.effective_engine==='deterministic-fallback'&&result.production_ready===false&&result.provider_network_test==='not-run'&&result.database_test==='not-run','blank configuration preflight failed');
  return {direct_dependencies:direct,credential_template:'blank',preflight:'offline',npm_advisory_scan:'not applicable to empty package dependency manifest; runtime/OS not audited'};
});
measure('tracked_credential_patterns',()=>{
  const scan=git(['grep','-I','-l','-E','gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{35,}|sk-[A-Za-z0-9_-]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|AIza[A-Za-z0-9_-]{35}','--','.']);
  requireValue(scan.status===1,'credential pattern match or scan error; inspect restricted paths privately');
  return {matches:0,scope:'tracked files only; heuristic, not a full secret audit'};
});
measure('local_documentation_links',()=>{
  let links=0;
  for(const file of files.filter(name=>name==='README.md'||/^docs\/.*\.md$/.test(name))){
    const text=fs.readFileSync(path.join(root,file),'utf8');
    for(const match of text.matchAll(/\]\(([^)]+)\)/g)){
      const target=match[1].split('#')[0];
      if(!target||/^[a-z][a-z0-9+.-]*:/i.test(target))continue;
      const resolved=path.resolve(root,path.dirname(file),target);
      requireValue(resolved.startsWith(root+path.sep)&&fs.existsSync(resolved),`unresolved local link in ${file}`);links++;
    }
  }
  return {resolved:links,scope:'local files; no claim about external network availability or anchors'};
});
if(!env.CHROMIUM_BIN||!fs.existsSync(env.CHROMIUM_BIN)){
  unverified('demo_browser','Set CHROMIUM_BIN to an existing local Chromium or Chrome executable. No automatic download.');
  unverified('organization_browser','Set CHROMIUM_BIN to an existing local Chromium or Chrome executable.');
}else{
  measure('demo_browser',()=>{
    const output=successful(node(['scripts/verify-role-ui.mjs']));
    const cells=(output.match(/^\{"role":/gm)||[]).length,guided=(output.match(/BROWSER_GUIDED_DEMO PASS width=/g)||[]).length,batteryTracks=(output.match(/BROWSER_BATTERY_TRACKS PASS width=/g)||[]).length;
    requireValue(cells===16&&guided===2&&batteryTracks===2&&/FAILED_CELLS 0/.test(output)&&/BROWSER_HAPPY_PATH PASS/.test(output)&&/BROWSER_LOCKED_ROLE PASS/.test(output),'browser evidence missing or failed');
    return {role_viewport_cells:cells,guided_activation_cells:guided,battery_track_cells:batteryTracks,full_workflow:true};
  });
  measure('organization_browser',()=>{
    const output=successful(node(['scripts/verify-organization-ui.mjs']));
    const widths=(output.match(/ORGANIZATION_UI PASS width=/g)||[]).length;
    requireValue(widths===2,'authenticated browser evidence missing or failed');return {authenticated_widths:widths};
  });
}
measure('equipment_claim_fail_closed',()=>{
  const result=node(['scripts/check-equipment-readiness.mjs']);
  requireValue(result.status===1,'equipment checker did not report expected blocked status');
  const report=JSON.parse(result.stdout);
  requireValue(report.status==='BLOCKED_INDEPENDENT_REVIEW_REQUIRED'&&report.certificate_verified===false&&report.assessor_independence_verified===false&&report.operational_approval_verified===false&&report.hardware_enabled===false&&report.production_ready===false,'equipment readiness must fail closed');
  return {expected_status:report.status,missing_fields:report.missing_fields.length,hardware_enabled:false};
});
const pass=checks.every(check=>check.status==='PASS');
console.log(JSON.stringify({commit:sha,mode:'local-synthetic-prototype',local_verification:pass?'PASS':'NOT_PASSED',production_release:'BLOCKED_INDEPENDENT_REVIEW_AND_DEPLOYMENT_REQUIRED',checks,duration_ms:Math.round(performance.now()-start),limitations:['No independent equipment certification, real hardware, public hosting, SSO/MFA or production load test.','No standalone lint/typecheck configuration in this Javascript-only repository; syntax and behavior tests run.','An automated gate is not independent human or operational approval.']},null,2));
process.exitCode=pass?0:1;
