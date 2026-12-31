import { initDatabase, verifyAuditChain, verifyAuditHistory } from '../src/db/database.js';
import { seedDatabase } from '../src/db/seed.js';
import { createApp } from '../src/server/app.js';
import { createLocalHttpServer } from '../src/server/perimeter.js';
import { CONFIG } from '../src/config.js';

CONFIG.LLM_PROVIDER = 'none'; CONFIG.DEMO_MODE = true; CONFIG.OPENAI_API_KEY = ''; CONFIG.GEMINI_API_KEY = '';
const db = initDatabase(':memory:'); seedDatabase(db);
const server = createLocalHttpServer(createApp({ db, logger: () => {} }));
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

async function burst(label, total, make) {
  const started = performance.now();
  const outcomes = {};
  const latencies = [];
  let index = 0;
  async function worker() {
    while (index < total) {
      const i = index++;
      const t0 = performance.now();
      try {
        const res = await make(i);
        outcomes[res.status] = (outcomes[res.status] || 0) + 1;
        await res.text();
      } catch { outcomes.error = (outcomes.error || 0) + 1; }
      latencies.push(performance.now() - t0);
    }
  }
  await Promise.all(Array.from({ length: 24 }, worker));
  latencies.sort((a, b) => a - b);
  const pct = p => Math.round(latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))] * 10) / 10;
  return { label, total, outcomes, p50_ms: pct(0.5), p95_ms: pct(0.95), elapsed_ms: Math.round(performance.now() - started) };
}

const reads = await burst('read burst', 300, () => fetch(`${origin}/api/incidents`));
const writes = await burst('same-key write burst', 200, () => fetch(`${origin}/api/simulate/telemetry`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'load-local-same-key' },
  body: JSON.stringify({ station_id: 'STN-NCR-01', bay_id: 'B2', preset: 'HEALTHY' }),
}));
const ready = await fetch(`${origin}/api/ready`);
const result = {
  environment: { node: process.version, platform: process.platform, arch: process.arch },
  measured_at: new Date().toISOString(),
  note: 'Local single-process loopback observation against admission caps. Not production capacity, users, or an SLA.',
  reads, writes,
  ready_status: ready.status,
  audit_valid: verifyAuditChain(db).valid && verifyAuditHistory(db).valid,
  heap_used_mib: Math.round(process.memoryUsage().heapUsed / 1048576 * 10) / 10,
};
console.log(JSON.stringify(result, null, 2));
server.close(); db.close();
if (!result.audit_valid || reads.outcomes.error || writes.outcomes.error) process.exit(1);
