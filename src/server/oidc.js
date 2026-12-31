import crypto from 'node:crypto';

// OIDC authorization code + PKCE (S256), zero dependencies. ID tokens are
// verified against the issuer JWKS with an RS256/ES256 allowlist. No
// auto-provisioning: sub must be pre-mapped to a username/role. MFA is
// performed by the IdP and enforced here via a required amr value.

const b64urlJson = part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
const sha256 = value => crypto.createHash('sha256').update(value).digest();

export function createOidc({ issuer, clientId, clientSecret = '', redirectUri, mapping, requiredAmr = '', allowHttpIssuer = false, fetchImpl = fetch, now = () => Date.now() }) {
  const issuerUrl = new URL(issuer);
  if (issuerUrl.protocol !== 'https:' && !(allowHttpIssuer && issuerUrl.hostname === '127.0.0.1')) {
    throw new Error('OIDC issuer must be HTTPS.');
  }
  if (!clientId || !redirectUri || !Array.isArray(mapping) || !mapping.length) throw new Error('Invalid OIDC configuration.');
  const bySub = new Map(mapping.map(m => [m.sub, m]));
  const pending = new Map();
  let discovery = null;
  let jwks = null;

  async function boundedJson(url, options = {}) {
    const target = new URL(url);
    const issuerOrigin = new URL(issuer).origin;
    const loopback = allowHttpIssuer && target.hostname === '127.0.0.1';
    if ((target.protocol !== 'https:' && !loopback) || target.origin !== issuerOrigin) {
      throw new Error('OIDC endpoint origin denied.');
    }
    const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(5000), redirect: 'error' });
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 65536) throw new Error('OIDC response too large.');
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (!response.ok) throw new Error(`OIDC endpoint failed: ${response.status}`);
    return JSON.parse(text);
  }
  async function discover() {
    if (!discovery) {
      discovery = await boundedJson(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
      if (discovery.issuer !== issuer) throw new Error('OIDC discovery issuer mismatch.');
    }
    return discovery;
  }
  async function keyFor(kid, refetch = false) {
    const doc = await discover();
    if (!jwks || refetch) jwks = await boundedJson(doc.jwks_uri);
    const jwk = (jwks.keys || []).find(k => k.kid === kid);
    if (!jwk && !refetch) return keyFor(kid, true);
    if (!jwk) throw new Error('OIDC signing key not found.');
    return crypto.createPublicKey({ key: jwk, format: 'jwk' });
  }

  async function start() {
    const doc = await discover();
    const authTarget = new URL(doc.authorization_endpoint);
    if ((authTarget.protocol !== 'https:' && !(allowHttpIssuer && authTarget.hostname === '127.0.0.1')) ||
        authTarget.origin !== new URL(issuer).origin) throw new Error('OIDC authorization endpoint origin denied.');
    for (const [state, flow] of pending) if (flow.expiresAt <= now()) pending.delete(state);
    if (pending.size >= 64) throw new Error('Too many pending OIDC flows.');
    const state = crypto.randomBytes(32).toString('hex');
    const nonce = crypto.randomBytes(32).toString('hex');
    const verifier = crypto.randomBytes(48).toString('base64url');
    pending.set(state, { nonce, verifier, expiresAt: now() + 300000 });
    const params = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
      scope: 'openid profile', state, nonce,
      code_challenge: sha256(verifier).toString('base64url'), code_challenge_method: 'S256',
    });
    return { location: `${doc.authorization_endpoint}?${params}`, state };
  }

  async function callback({ code, state }) {
    const flow = pending.get(state);
    pending.delete(state);
    if (!flow || flow.expiresAt <= now() || typeof code !== 'string' || !code || code.length > 2048) {
      throw new Error('OIDC state invalid or expired.');
    }
    const doc = await discover();
    const body = new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: redirectUri,
      client_id: clientId, code_verifier: flow.verifier,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
    });
    const tokens = await boundedJson(doc.token_endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
    });
    const parts = String(tokens.id_token || '').split('.');
    if (parts.length !== 3) throw new Error('OIDC ID token malformed.');
    const header = b64urlJson(parts[0]);
    const claims = b64urlJson(parts[1]);
    if (!['RS256', 'ES256'].includes(header.alg)) throw new Error('OIDC ID token algorithm denied.');
    const key = await keyFor(header.kid);
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    const signature = Buffer.from(parts[2], 'base64url');
    const valid = header.alg === 'RS256'
      ? crypto.verify('sha256', signed, { key, padding: crypto.constants.RSA_PKCS1_PADDING }, signature)
      : crypto.verify('sha256', signed, { key, dsaEncoding: 'ieee-p1363' }, signature);
    if (!valid) throw new Error('OIDC ID token signature invalid.');
    const nowSec = Math.floor(now() / 1000);
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== issuer || !audiences.includes(clientId) ||
        (audiences.length > 1 && claims.azp !== clientId) ||
        typeof claims.exp !== 'number' || claims.exp < nowSec - 60 ||
        typeof claims.iat !== 'number' || claims.iat > nowSec + 60 ||
        claims.nonce !== flow.nonce) {
      throw new Error('OIDC ID token claims invalid.');
    }
    if (requiredAmr && !(Array.isArray(claims.amr) && claims.amr.includes(requiredAmr))) {
      throw new Error('OIDC required authentication method missing.');
    }
    const mapped = bySub.get(claims.sub);
    if (!mapped) throw new Error('OIDC subject is not provisioned.');
    return Object.freeze({ username: mapped.username, role: mapped.role });
  }

  return Object.freeze({ start, callback });
}
