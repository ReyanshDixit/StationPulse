import crypto from 'node:crypto';
import { verifyAuditChain } from './database.js';

// External custody anchor hook: publishes the audit head digest to an
// operator-configured HTTPS endpoint and verifies the returned receipt.
// Disabled unless STATIONPULSE_ANCHOR_URL is set. A local mock anchor proves
// the hook contract only; real custody anchoring remains unverified.

export async function publishAuditAnchor(db, { url = process.env.STATIONPULSE_ANCHOR_URL || '', secret = process.env.STATIONPULSE_ANCHOR_SECRET || '', fetchImpl = fetch } = {}) {
  if (!url) return { anchored: false, reason: 'anchor hook disabled' };
  if (!secret) throw new Error('Anchor secret is required.');
  const target = new URL(url);
  if (target.protocol !== 'https:' && target.hostname !== '127.0.0.1') {
    throw new Error('Anchor URL must be HTTPS.');
  }
  const chain = verifyAuditChain(db);
  if (!chain.valid) throw new Error('Cannot anchor an invalid audit chain.');
  const payload = { total_events: chain.total_events, head_hash: chain.head_hash, anchored_at: new Date().toISOString() };
  const response = await fetchImpl(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(5000), redirect: 'error',
  });
  const text = await response.text();
  if (text.length > 16384 || !response.ok) throw new Error('Anchor endpoint failed.');
  const receipt = JSON.parse(text);
  const expected = crypto.createHmac('sha256', secret).update(`${payload.head_hash}:${payload.total_events}`).digest('hex');
  if (receipt.receipt !== expected) throw new Error('Anchor receipt mismatch.');
  return { anchored: true, ...payload, receipt: receipt.receipt };
}
