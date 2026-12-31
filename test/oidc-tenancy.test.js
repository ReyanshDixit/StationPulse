import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createOidc } from '../src/server/oidc.js';
import { loadTenantRegistry, tenantForHost } from '../src/server/tenancy.js';
import { initDatabase } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';

async function mockIdp(t, claimsOverride = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
  let issuer;
  let expectedChallenge;
  let nonce;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, issuer);
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/.well-known/openid-configuration') {
      return res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` }));
    }
    if (url.pathname === '/jwks') return res.end(JSON.stringify({ keys: [jwk] }));
    if (url.pathname === '/token') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const params = new URLSearchParams(body);
      const challenge = crypto.createHash('sha256').update(params.get('code_verifier')).digest('base64url');
      if (challenge !== expectedChallenge || params.get('code') !== 'good-code') {
        res.statusCode = 400; return res.end(JSON.stringify({ error: 'invalid_grant' }));
      }
      const nowSec = Math.floor(Date.now() / 1000);
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-key', typ: 'JWT' })).toString('base64url');
      const claims = Buffer.from(JSON.stringify({
        iss: issuer, aud: 'stationpulse', sub: 'user-123', exp: nowSec + 600, iat: nowSec,
        nonce, amr: ['pwd', 'mfa'], ...claimsOverride,
      })).toString('base64url');
      const signature = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING }).toString('base64url');
      return res.end(JSON.stringify({ id_token: `${header}.${claims}.${signature}`, token_type: 'Bearer' }));
    }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());
  return {
    issuer,
    async begin(oidc) {
      const location = new URL((await oidc.start()).location);
      expectedChallenge = location.searchParams.get('code_challenge');
      nonce = location.searchParams.get('nonce');
      return location.searchParams.get('state');
    },
  };
}

function oidcFor(issuer, extra = {}) {
  return createOidc({
    issuer, clientId: 'stationpulse', redirectUri: 'https://pulse.example/api/auth/oidc/callback',
    mapping: [{ sub: 'user-123', username: 'priya.ops', role: 'ops' }],
    requiredAmr: 'mfa', allowHttpIssuer: true, ...extra,
  });
}

test('oidc authorization code + PKCE maps provisioned subject', async t => {
  const idp = await mockIdp(t);
  const oidc = oidcFor(idp.issuer);
  const state = await idp.begin(oidc);
  assert.deepEqual(await oidc.callback({ code: 'good-code', state }), { username: 'priya.ops', role: 'ops' });
  await assert.rejects(() => oidc.callback({ code: 'good-code', state }), /state invalid/);
});

test('oidc denies unmapped subject and missing MFA', async t => {
  const idp1 = await mockIdp(t, { sub: 'stranger' });
  const oidc1 = oidcFor(idp1.issuer);
  await assert.rejects(async () => oidc1.callback({ code: 'good-code', state: await idp1.begin(oidc1) }), /not provisioned/);
  const idp2 = await mockIdp(t, { amr: ['pwd'] });
  const oidc2 = oidcFor(idp2.issuer);
  await assert.rejects(async () => oidc2.callback({ code: 'good-code', state: await idp2.begin(oidc2) }), /authentication method/);
});

test('tenant registry isolates hosts and databases', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-tenants-'));
  const registryFile = path.join(dir, 'tenants.json');
  const tenants = [
    { tenant_id: 'alpha', public_host: 'alpha.example', db_path: path.join(dir, 'alpha.db') },
    { tenant_id: 'beta', public_host: 'beta.example', db_path: path.join(dir, 'beta.db') },
  ];
  fs.writeFileSync(registryFile, JSON.stringify(tenants), { mode: 0o600 });
  const registry = loadTenantRegistry(registryFile);
  assert.equal(tenantForHost(registry, 'alpha.example:443').tenant_id, 'alpha');
  assert.equal(tenantForHost(registry, 'evil.example'), null);
  const alpha = initDatabase(tenants[0].db_path); seedDatabase(alpha);
  const beta = initDatabase(tenants[1].db_path); seedDatabase(beta);
  alpha.prepare("UPDATE incidents SET title='Alpha only' WHERE id='inc_seed_1001'").run();
  assert.equal(beta.prepare("SELECT title FROM incidents WHERE id='inc_seed_1001'").get().title.includes('Alpha'), false);
  alpha.close(); beta.close();
});

test('oidc session rotation, logout, secure cookie, role spoof rejection', async t => {
  const { createOrganizationAuth } = await import('../src/server/auth.js');
  const { CONFIG } = await import('../src/config.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-oidc-session-'));
  const salt = crypto.randomBytes(16);
  const accountFile = path.join(dir, 'accounts.json');
  fs.writeFileSync(accountFile, JSON.stringify({ version: 1, accounts: [{
    username: 'priya.ops', role: 'ops', salt: salt.toString('hex'),
    password_hash: crypto.scryptSync('correct horse battery staple', salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex'),
  }] }), { mode: 0o600 });
  const auth = createOrganizationAuth({ file: accountFile });
  const previous = { DEPLOYED_MODE: CONFIG.DEPLOYED_MODE, MODE: CONFIG.MODE, PUBLIC_HOST: CONFIG.PUBLIC_HOST,
    DEPLOYMENT_APPROVED_BY: CONFIG.DEPLOYMENT_APPROVED_BY, DEPLOYMENT_APPROVED_AT: CONFIG.DEPLOYMENT_APPROVED_AT,
    DEPLOYMENT_APPROVED_FOR: CONFIG.DEPLOYMENT_APPROVED_FOR, PROVENANCE_KEY_FILE: CONFIG.PROVENANCE_KEY_FILE };
  Object.assign(CONFIG, { DEPLOYED_MODE: true, MODE: 'organization', PUBLIC_HOST: 'pulse.example',
    DEPLOYMENT_APPROVED_BY: 'tester', DEPLOYMENT_APPROVED_AT: new Date().toISOString(),
    DEPLOYMENT_APPROVED_FOR: 'pulse.example', PROVENANCE_KEY_FILE: '/etc/secrets/provenance.key' });
  t.after(() => Object.assign(CONFIG, previous));
  const makeRes = () => ({ headers: {}, setHeader(k, v) { this.headers[k] = v; }, getHeader(k) { return this.headers[k]; } });
  const res1 = makeRes();
  auth.issueSession({ headers: {} }, res1, { username: 'priya.ops', role: 'ops' });
  assert.match(res1.headers['Set-Cookie'], /Secure/);
  const token1 = res1.headers['Set-Cookie'].match(/stationpulse_session=([a-f0-9]{64})/)[1];
  const res2 = makeRes();
  auth.issueSession({ headers: { cookie: `stationpulse_session=${token1}` } }, res2, { username: 'priya.ops', role: 'ops' });
  const token2 = res2.headers['Set-Cookie'].match(/stationpulse_session=([a-f0-9]{64})/)[1];
  assert.notEqual(token1, token2);
  assert.equal(auth.identify({ headers: { cookie: `stationpulse_session=${token1}` } }), null);
  assert.equal(auth.identify({ headers: { cookie: `stationpulse_session=${token2}` } }).username, 'priya.ops');
  assert.throws(() => auth.issueSession({ headers: {} }, makeRes(), { username: 'priya.ops', role: 'driver' }), /Error/);
  auth.logout({ headers: { cookie: `stationpulse_session=${token2}` } }, makeRes());
  assert.equal(auth.identify({ headers: { cookie: `stationpulse_session=${token2}` } }), null);
});
