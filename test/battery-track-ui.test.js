import test from 'node:test';
import assert from 'node:assert/strict';
import {trackActor,mayAllocate,casePolicy,visibleCustody,renderCase,renderHistory} from '../public/js/views/battery-tracks.js';
import {renderDemoWalkthrough} from '../public/js/demo-guide.js';

test('track actor always uses authenticated identity, and role-specific permission is explicit',()=>{
  assert.deepEqual(trackActor({lastRole:'tech'}),{actor_role:'technician',actor_name:'demo-tech'});
  assert.deepEqual(trackActor({lastRole:'ops',authenticatedUser:{role:'driver',username:'fixture-driver'}}),{actor_role:'driver',actor_name:'fixture-driver'});
  assert.equal(mayAllocate('ops'),true);assert.equal(mayAllocate('partner'),true);assert.equal(mayAllocate('driver'),false);assert.equal(mayAllocate('technician'),false);
});
test('only named respondent can respond after evidence; only different Ops account can close after response',()=>{
  const driver={actor_role:'driver',actor_name:'demo-driver'},ops={actor_role:'ops',actor_name:'demo-ops'};
  const record={status:'OPEN',respondent:'demo-driver',evidence:[],response:null};
  assert.equal(casePolicy(record,driver).respond,false);
  record.evidence.push({note:'Synthetic observation'});
  assert.equal(casePolicy(record,driver).respond,true);
  assert.equal(casePolicy(record,{...driver,actor_name:'other-driver'}).respond,false);
  assert.equal(casePolicy(record,ops).close,false);
  record.response={note:'Synthetic reply'};record.status='RESPONDED';
  assert.equal(casePolicy(record,ops).close,true);
  assert.equal(casePolicy({...record,respondent:'demo-ops'},ops).close,false);
  assert.equal(casePolicy({...record,status:'CLOSED'},ops).close,false);
});
test('demo driver sees only own cases/packs and involved handover history while authenticated projection is preserved',()=>{
  const data={batteries:[{battery_id:'B-1',holder:'driver:demo-driver'},{battery_id:'B-2',holder:'driver:other'}],cases:[{battery_id:'B-1',respondent:'demo-driver'},{battery_id:'B-2',respondent:'other'}],history:[{battery_id:'B-1',from_holder:'station:A',to_holder:'driver:demo-driver'},{battery_id:'B-2',from_holder:'station:B',to_holder:'driver:other'}],history_truncated:false};
  const scoped=visibleCustody(data,{actor_role:'driver',actor_name:'demo-driver'});
  assert.deepEqual(scoped.batteries,[data.batteries[0]]);assert.deepEqual(scoped.cases,[data.cases[0]]);assert.deepEqual(scoped.history,[data.history[0]]);
  assert.deepEqual(visibleCustody(data,{actor_role:'driver',actor_name:'fixture-driver'},true),data);
});
test('case detail exposes original discrepancy and escapes recorded content; history exposes custody movement',()=>{
  const record={status:'OPEN',respondent:'demo-driver',battery_id:'BAT-101',case_id:'case_fixture',kind:'MISMATCH',note:'<script>fixture</script>',reported_from:'station:A',reported_to:'repair:demo-tech',condition:'OK',opened_by:'demo-ops',evidence:[{note:'<img src=x>',actor_name:'demo-ops',actor_role:'ops'}],response:null};
  const html=renderCase(record,{actor_role:'driver',actor_name:'demo-driver'});
  assert.match(html,/Initial observation/);assert.match(html,/station:A → repair:demo-tech/);assert.match(html,/&lt;script&gt;/);assert.doesNotMatch(html,/<script>|<img/);assert.match(html,/battery-case-response-form/);assert.doesNotMatch(html,/battery-case-close-form|battery-case-evidence-form/);
  assert.match(renderHistory([{battery_id:'BAT-101',from_holder:'station:A',to_holder:'driver:demo-driver'}],true),/Showing a bounded recent history/);
});
test('guided demo presents all challenges while new track links remain disabled until readiness',()=>{
  const html=renderDemoWalkthrough();
  assert.match(html,/Right battery, right driver/i);assert.match(html,/Who has the battery/i);assert.match(html,/Track 3 · Station back in service/);assert.equal([...html.matchAll(/data-demo-track="(?:allocate|custody)" data-demo-role="(?:ops|driver)" disabled/g)].length,4);
});
