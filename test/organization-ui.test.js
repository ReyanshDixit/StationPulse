import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { api, resetClientSession, setAuthenticationRequiredHandler, setClientPrincipal } from '../public/js/api.js';
import { normalizeSession, sessionWorkspace, sameSession, sessionIdentity, confirmedLoginSession } from '../public/js/auth-session.js';
import { initDatabase } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { getIncidentBundle, assignTechnician } from '../src/services/incident-service.js';
import { deriveViewPolicy } from '../public/js/views/view-policy.js';

const response = (data, status=200) => new Response(JSON.stringify(status===200?{ok:true,data}:{ok:false,error:{code:'AUTH_INVALID_CREDENTIALS',message:'Denied'}}),{status,headers:{'Content-Type':'application/json'}});
const organization=role=>normalizeSession({mode:'organization',authenticated:true,user:{username:'test-user',role}});
const cleanup=t=>{resetClientSession();setAuthenticationRequiredHandler(null);t.after(()=>{resetClientSession();setAuthenticationRequiredHandler(null);});};

test('malformed or unauthenticated sessions cannot expose a workspace; valid role mapping cannot be overridden',()=>{
  for(const session of [null,{}, {mode:'other',authenticated:true,user:null},{mode:'organization',authenticated:true,user:null},{mode:'organization',authenticated:true,user:{username:'<svg>',role:'ops'}},{mode:'organization',authenticated:true,user:{username:'test-user',role:'root'}},{mode:'organization',authenticated:false,user:{username:'test-user',role:'ops'}}]) assert.equal(normalizeSession(session),null);
  const demo=normalizeSession({mode:'demo',authenticated:false,user:null});
  const locked=normalizeSession({mode:'organization',authenticated:false,user:null});
  assert.equal(sessionWorkspace(locked,'ops'),null);
  assert.equal(sessionWorkspace(demo,'partner'),'partner');
  for(const [role,view] of [['ops','ops'],['partner','partner'],['technician','tech'],['driver','driver']]){
    const value=organization(role);
    for(const requested of ['ops','partner','tech','driver','root'])assert.equal(sessionWorkspace(value,requested),view);
  }
  assert.equal(sessionIdentity(organization('technician')),'test-user · Technician');
  assert.equal(sameSession(organization('ops'),organization('ops')),true);
  assert.equal(sameSession(organization('partner'),organization('ops')),false);
});

test('login confirmation binds the requested account and observed session to the authenticated response',()=>{
  const ops=organization('ops');
  const driver={mode:'organization',authenticated:true,user:{username:'other-user',role:'driver'}};
  const locked={mode:'organization',authenticated:false,user:null};
  assert.deepEqual(confirmedLoginSession('test-user',ops,ops),ops);
  assert.equal(confirmedLoginSession('other-user',ops,ops),null);
  for(const next of [driver,organization('partner'),locked,null,{mode:'demo',authenticated:false,user:null}])assert.equal(confirmedLoginSession('test-user',ops,next),null);
  assert.equal(confirmedLoginSession('other-user',driver,ops),null);
});

test('auth requests are never coalesced, retained as uncertain writes or assigned idempotency keys',async t=>{
  cleanup(t);const calls=[];
  const fixture=randomBytes(20).toString('hex');
  t.mock.method(globalThis,'fetch',async(path,opts)=>{calls.push({path,opts});if(calls.length===1)throw new Error('lost auth result');return response({mode:'organization',authenticated:false,user:null});});
  await assert.rejects(api.login('test-user',fixture),e=>e.code==='NETWORK_ERROR');
  await api.login('test-user',fixture);
  await Promise.all([api.getSession(),api.getSession()]);
  await api.logout();
  assert.equal(calls.length,5);
  assert.deepEqual(calls.map(call=>call.path),['/api/auth/login','/api/auth/login','/api/auth/session','/api/auth/session','/api/auth/logout']);
  assert.ok(calls.every(call=>call.opts.credentials==='same-origin'&&call.opts.cache==='no-store'&&!Object.hasOwn(call.opts.headers,'Idempotency-Key')));
  assert.deepEqual(JSON.parse(calls[1].opts.body),{username:'test-user',password:fixture});
  assert.equal(calls[4].opts.body,'{}');
});

test('session reset aborts stale requests, drops uncertain action keys and ignores old replies',async t=>{
  cleanup(t);const calls=[],resolvers=[];
  t.mock.method(globalThis,'fetch',(_path,opts)=>{calls.push(opts);return new Promise(resolve=>resolvers.push(resolve));});
  const oldRead=api.getDashboard();
  const oldWrite=api.closeIncident('synthetic-case',{actor_role:'ops'});
  const oldReadCheck=assert.rejects(oldRead,e=>e.code==='SESSION_CHANGED');
  const oldWriteCheck=assert.rejects(oldWrite,e=>e.code==='SESSION_CHANGED');
  resetClientSession();
  assert.ok(calls[0].signal.aborted&&calls[1].signal.aborted);
  const newRead=api.getDashboard();
  const newWrite=api.closeIncident('synthetic-case',{actor_role:'ops'});
  assert.notEqual(calls[1].headers['Idempotency-Key'],calls[3].headers['Idempotency-Key']);
  resolvers[0](response({private:'stale read'}));resolvers[1](response({private:'stale write'}));
  await oldReadCheck;await oldWriteCheck;
  resolvers[2](response({fresh:true}));resolvers[3](response({fresh:true}));
  assert.deepEqual(await newRead,{fresh:true});
  assert.deepEqual(await newWrite,{fresh:true});
});

test('401 from a protected route triggers lock handler but invalid login does not',async t=>{
  cleanup(t);let expired=0;
  setAuthenticationRequiredHandler(()=>{expired++;resetClientSession();});
  t.mock.method(globalThis,'fetch',async()=>response(null,401));
  await assert.rejects(api.login('test-user','synthetic-password-only'),e=>e.status===401);
  assert.equal(expired,0);
  await assert.rejects(api.getDashboard(),e=>e.code==='AUTHENTICATION_REQUIRED');
  assert.equal(expired,1);
});

test('technician UI never grants actions on another authenticated username, while demo policy remains intact',t=>{
  const db=initDatabase(':memory:');seedDatabase(db);t.after(()=>db.close());
  assignTechnician(db,'inc_seed_1002',{assigned_by:'fixture-ops',assigned_by_role:'ops',technician_name:'fixture-tech',eta_minutes:15});
  const bundle=getIncidentBundle(db,'inc_seed_1002');
  const demo=deriveViewPolicy(bundle,'tech');
  const assigned=deriveViewPolicy(bundle,'tech',Date.now(),{username:'fixture-tech',role:'technician'});
  const unassigned=deriveViewPolicy(bundle,'tech',Date.now(),{username:'other-user',role:'technician'});
  assert.equal(demo.canStartRepair,true);
  assert.equal(assigned.canStartRepair,true);
  assert.equal(unassigned.hasAssignment,true);
  assert.equal(unassigned.assigned,false);
  for(const action of ['canStartRepair','canRepair','canVerify','canReview','canApprove'])assert.equal(unassigned[action],false);
});

test('the static shell hides organization identity and role controls pending session lookup',()=>{
  const html=fs.readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
  const main=fs.readFileSync(new URL('../public/js/main.js',import.meta.url),'utf8');
  assert.match(html,/class="role-tabs"[^>]*hidden/);
  assert.match(html,/id="workspace-actions" hidden/);
  assert.match(html,/id="sign-out-btn" hidden/);
  assert.match(main,/autocomplete="current-password"/);
  assert.match(main,/form\.elements\.password\.value = ''/);
  assert.doesNotMatch(main,/localStorage|sessionStorage|document\.cookie/);
});

test('organization business reads and writes declare expected nonsecret principal; mismatch locks without retry',async t=>{
  cleanup(t);let mismatches=0;
  setClientPrincipal('fixture-ops');
  setAuthenticationRequiredHandler(reason=>{if(reason==='principal-mismatch')mismatches++;resetClientSession();});
  const calls=[];
  t.mock.method(globalThis,'fetch',async(path,opts)=>{
    calls.push({path,opts});
    if(path==='/api/health'||path==='/api/auth/logout')return response({});
    return new Response(JSON.stringify({ok:false,error:{code:'AUTH_ACTOR_CHANGED',message:'Denied'}}),{status:403});
  });
  await api.getHealth();
  await assert.rejects(api.closeIncident('synthetic-case',{actor_role:'ops'}),e=>e.code==='AUTH_ACTOR_CHANGED');
  await api.logout();
  assert.equal(calls.length,3);
  assert.equal(calls[0].opts.headers['X-StationPulse-Actor'],'fixture-ops');
  assert.equal(calls[1].opts.headers['X-StationPulse-Actor'],'fixture-ops');
  assert.equal(calls[2].opts.headers['X-StationPulse-Actor'],undefined);
  assert.equal(mismatches,1);
});
