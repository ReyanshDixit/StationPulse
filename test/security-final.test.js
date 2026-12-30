import assert from 'node:assert/strict';
import test from 'node:test';
import { containsCredentialText } from '../src/agent/tools.js';
import { initDatabase, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/server/app.js';
import { createLocalHttpServer } from '../src/server/perimeter.js';
import { createOrganizationAuth } from '../src/server/auth.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, scryptSync } from 'node:crypto';

const marker = ['sk-', 'FIXTURE_NOT_REAL_', 'A12345678'].join('');
const namedValue = ['SYNTHETIC', 'ONLY', 'FIELD_VALUE'].join('_');

test('credential scan rejects nested keys and named credential fields without rejecting ordinary explanatory text', () => {
  for (const value of [
    { answers: { [marker]: 'synthetic' } },
    { answers: { password: namedValue } },
    { answers: { nested: [{ ['api'+'\u200b'+'_key']: namedValue }] } },
    { answers: { 'ＡｃｃｅｓｓＴｏｋｅｎ': namedValue } },
    { answers: { authorization: { synthetic: namedValue } } },
    { answers: { refresh_token: namedValue } },
    { answers: { clientSecret: namedValue } },
    { answers: { 'private key': namedValue } },
    { answers: { TOKEN: namedValue } },
  ]) assert.equal(containsCredentialText(value), true);
  for (const value of [
    { notes: 'Synthetic explanation: use a dedicated password manager' },
    { answers: { password_hint: 'Synthetic instruction to leave the field blank' } },
    { answers: { token_count: 4, client_secret_note: 'Synthetic explanation' } },
    { answers: { password: '', api_key: null, access_token: '  ' } },
    { answers: { notes: 'Synthetic ordinary observation' } },
  ]) assert.equal(containsCredentialText(value), false);
});

test('HTTP rejects credential keys or named fields before append-only audit/evidence writes', async t => {
  const db = initDatabase(':memory:');
  seedDatabase(db);
  const logs = [];
  const server = createLocalHttpServer(createApp({ db, logger: line => logs.push(line) }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); db.close(); });
  const url = `http://127.0.0.1:${server.address().port}/api/incidents/INC-1001/info`;
  const count = table => db.prepare(`SELECT count(*) n FROM ${table}`).get().n;
  const auditBefore = verifyAuditChain(db);
  const evidenceBefore = count('evidence');
  const incidentBefore = db.prepare("SELECT * FROM incidents WHERE id='inc_seed_1001'").get();
  const responses = [];
  for (const answers of [{ [marker]: 'synthetic' }, { password: namedValue }, { nested: [{ apiKey: namedValue }] }]) {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ actor_role: 'partner', actor_name: 'Synthetic fixture', answers }) });
    assert.equal(res.status, 400);
    const data = await res.json();
    assert.equal(data.error.code, 'SYNTHETIC_DATA_REQUIRED');
    responses.push(data);
  }
  assert.equal(verifyAuditChain(db).head_hash, auditBefore.head_hash);
  assert.equal(verifyAuditChain(db).total_events, auditBefore.total_events);
  assert.equal(count('evidence'), evidenceBefore);
  assert.deepEqual(db.prepare("SELECT * FROM incidents WHERE id='inc_seed_1001'").get(), incidentBefore);
  assert.equal(verifyAuditHistory(db).valid, true);
  for (const text of [JSON.stringify(logs), JSON.stringify(responses), JSON.stringify(db.prepare('SELECT payload_json FROM audit_events').all()), JSON.stringify(db.prepare('SELECT payload_json FROM evidence').all())]) {
    assert.equal(text.includes(marker), false);
    assert.equal(text.includes(namedValue), false);
  }
  const benign = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ actor_role: 'partner', actor_name: 'Synthetic fixture', answers: { notes: 'Synthetic ordinary observation' } }) });
  assert.equal(benign.status, 200);
  assert.equal(verifyAuditChain(db).valid, true);
  assert.equal(verifyAuditHistory(db).valid, true);
});

test('organization duplicate override is Operations-only and requires a substantive recorded reason', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-duplicate-role-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const password = randomBytes(18).toString('hex');
  const accounts = [{ username: 'fixture-ops', role: 'ops' }, { username: 'fixture-partner', role: 'partner' }].map(({ username, role }) => {
    const salt = randomBytes(16);
    return { username, role, salt: salt.toString('hex'), password_hash: scryptSync(password, salt, 64).toString('hex') };
  });
  const file = path.join(directory, 'accounts.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, accounts }), { mode: 0o600 });
  const db = initDatabase(':memory:');
  seedDatabase(db);
  const server = createLocalHttpServer(createApp({ db, auth: createOrganizationAuth({ file }), logger: () => {} }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); db.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const req = (route, body, headers = {}) => fetch(origin + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...headers }, body: JSON.stringify(body) });
  const login = async username => {
    const res = await req('/api/auth/login', { username, password });
    assert.equal(res.status, 200);
    return { Cookie: res.headers.get('set-cookie').split(';')[0], 'X-StationPulse-Actor': username };
  };
  const ops = await login('fixture-ops');
  const partner = await login('fixture-partner');
  const incident = { station_id: 'STN-NCR-01', affected_bay_ids: ['B2'], category: 'CONNECTOR_ISSUE', title: 'Synthetic duplicate report', description: 'Synthetic observation on existing affected bay', reporter_name: 'Synthetic fixture' };
  const count = table => db.prepare(`SELECT count(*) n FROM ${table}`).get().n;
  const incidentsBefore = count('incidents');
  const evidenceBefore = count('evidence');
  const auditBefore = verifyAuditChain(db);
  const partnerOverride = await req('/api/incidents', { ...incident, reporter_role: 'partner', force_new: true, force_reason: 'Synthetic justification' }, partner);
  assert.equal(partnerOverride.status, 403);
  assert.equal((await partnerOverride.json()).error.code, 'AUTH_FORBIDDEN');
  for (const force_reason of [undefined, '   ', ' abc ', null]) {
    const denied = await req('/api/incidents', { ...incident, reporter_role: 'ops', force_new: true, force_reason }, ops);
    assert.equal(denied.status, 400);
    assert.equal((await denied.json()).error.code, 'VALIDATION_ERROR');
  }
  assert.equal(count('incidents'), incidentsBefore);
  assert.equal(count('evidence'), evidenceBefore);
  assert.equal(verifyAuditChain(db).head_hash, auditBefore.head_hash);
  const ordinary = await req('/api/incidents', { ...incident, reporter_role: 'partner' }, partner);
  assert.equal(ordinary.status, 200);
  assert.equal((await ordinary.json()).data.duplicate, true);
  assert.equal(count('incidents'), incidentsBefore);
  const linked = db.prepare("SELECT payload_json FROM audit_events WHERE event_type='DUPLICATE_REPORT_LINKED' ORDER BY seq DESC LIMIT 1").get();
  assert.equal(Object.hasOwn(JSON.parse(linked.payload_json), 'force_reason'), false);
  const force_reason = 'Synthetic independently justified separate report';
  const approved = await req('/api/incidents', { ...incident, reporter_role: 'ops', force_new: true, force_reason }, ops);
  assert.equal(approved.status, 201);
  const data = (await approved.json()).data;
  assert.equal(data.duplicate, false);
  assert.equal(count('incidents'), incidentsBefore + 1);
  const event = db.prepare("SELECT actor_name,actor_role,payload_json FROM audit_events WHERE incident_id=? AND event_type='INCIDENT_CREATED'").get(data.incident.id);
  assert.equal(event.actor_name, 'fixture-ops');
  assert.equal(event.actor_role, 'ops');
  assert.equal(JSON.parse(event.payload_json).force_new, true);
  assert.equal(JSON.parse(event.payload_json).force_reason, force_reason);
  const evidence = db.prepare("SELECT payload_json FROM evidence WHERE incident_id=? AND type='FAULT_REPORT'").get(data.incident.id);
  assert.equal(JSON.parse(evidence.payload_json).force_reason, force_reason);
  assert.equal(verifyAuditChain(db).valid, true);
  assert.equal(verifyAuditHistory(db).valid, true);
});
