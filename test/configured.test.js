import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';

const configKeys = ['STATIONPULSE_MODE', 'STATIONPULSE_AUTH_FILE', 'HOST', 'PORT', 'STATIONPULSE_DB_PATH', 'STATIONPULSE_LLM_PROVIDER', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'STATIONPULSE_LLM_TIMEOUT_MS', 'MAX_TELEMETRY_AGE_MS', 'MAX_VERIFICATION_CHECK_AGE_MS', 'DUPLICATE_REPORT_WINDOW_MS'];
const repository = path.resolve(import.meta.dirname, '..');
const template = path.join(repository, '.env.example');
const secret = ['FIXTURE', 'CONFIGURATION', 'CREDENTIAL'].join('_');
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const name of [...configKeys, 'NODE_OPTIONS']) delete env[name];
  return { ...env, ...extra };
}
function run(file, env = {}, action = 'check') {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/configured.mjs', action, '--config-file', file], { cwd: repository, env: cleanEnv(env), encoding: 'utf8', timeout: 10000 });
}
function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-configured-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, fixture: path.join(dir, 'fixture.env'), database: path.join(dir, 'database.db') };
}
function assertNoDisclosure(result) {
  assert.equal((result.stdout + result.stderr).includes(secret), false);
}

async function liveConfigured(t, action, fixture) {
  const guard = path.join(path.dirname(fixture), 'network-denied.mjs');
  fs.writeFileSync(guard, 'globalThis.fetch = () => { throw new Error("Unexpected outbound request from configuration test"); };\n');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', guard, 'scripts/configured.mjs', action, '--config-file', fixture], { cwd: repository, env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', exited = false;
  child.stdout.on('data', bytes => { stdout += bytes.toString(); if (stdout.length > 64000) child.kill('SIGTERM'); });
  child.stderr.on('data', bytes => { stderr += bytes.toString(); if (stderr.length > 64000) child.kill('SIGTERM'); });
  const exit = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => { exited = true; resolve({ code, signal }); }); });
  t.after(async () => { if (!exited) { child.kill('SIGKILL'); await exit.catch(() => {}); } });
  const deadline = Date.now() + 10000;
  let url;
  while (!url && !exited && Date.now() < deadline) {
    url = stdout.match(/URL\s+: (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (!url) await pause(25);
  }
  assert.ok(url, 'Configured server did not start');
  const health = await fetch(url + '/api/health', { signal: AbortSignal.timeout(3000) });
  assert.equal(health.status, 200);
  const ready = await fetch(url + '/api/ready', { signal: AbortSignal.timeout(3000) });
  assert.equal(ready.status, 200);
  assert.equal((await ready.json()).data.audit_chain.valid, true);
  const engine = (await health.json()).data.engine;
  child.kill('SIGTERM');
  const stop = Date.now() + 7000;
  while (!exited && Date.now() < stop) await pause(25);
  assert.ok(exited, 'Configured server did not stop');
  assert.equal((await exit).code, 0);
  assertNoDisclosure({ stdout, stderr });
  return { engine, stdout };
}

test('tracked configuration template has blank credentials and preflights offline defaults', () => {
  const text = fs.readFileSync(template, 'utf8');
  assert.match(text, /^OPENAI_API_KEY=$/m);
  assert.match(text, /^GEMINI_API_KEY=$/m);
  const result = run(template);
  assert.equal(result.status, 0);
  const info = JSON.parse(result.stdout);
  assert.deepEqual(info, {
    ok: true, mode: 'simulation', host: '127.0.0.1', port: 3000, storage: 'default-file', configured_provider: 'none',
    effective_engine: 'deterministic-fallback', credential_status: 'not-required', llm_timeout_ms: 6000,
    freshness: { max_telemetry_age_ms: 600000, max_verification_check_age_ms: 900000, duplicate_report_window_ms: 7200000 },
    provider_network_test: 'not-run', database_test: 'not-run', production_ready: false,
  });
});

test('configuration preflight checks canonical provider, timeout ceiling, precedence and missing keys without writes or disclosure', t => {
  const { fixture, database, dir } = workspace(t);
  fs.writeFileSync(fixture, `HOST=LOCALHOST\nPORT=3001\nSTATIONPULSE_DB_PATH="${database}"\nSTATIONPULSE_LLM_PROVIDER=OPENAI\nOPENAI_API_KEY=${secret}\nSTATIONPULSE_LLM_TIMEOUT_MS=90000\n`, { mode: 0o600 });
  let result = run(fixture, { PORT: '3002' });
  assert.equal(result.status, 0); assertNoDisclosure(result);
  let info = JSON.parse(result.stdout);
  assert.equal(info.host, '127.0.0.1'); assert.equal(info.port, 3002); assert.equal(info.storage, 'custom-file');
  assert.equal(info.configured_provider, 'openai'); assert.equal(info.effective_engine, 'llm-openai');
  assert.equal(info.credential_status, 'present-not-validated'); assert.equal(info.llm_timeout_ms, 15000);
  result = run(fixture, { OPENAI_API_KEY: '' });
  assert.equal(result.status, 0); assertNoDisclosure(result); info = JSON.parse(result.stdout);
  assert.equal(info.effective_engine, 'deterministic-fallback'); assert.equal(info.credential_status, 'missing-offline-fallback');
  assert.deepEqual(fs.readdirSync(dir), ['fixture.env']);
});

test('malformed or unsupported configuration fails closed before DB access and rejects environment injection', t => {
  const { fixture, database, dir } = workspace(t);
  const rejected = [
    `OPENAI_API_KEY=${secret}\nNODE_OPTIONS=--import=/nonexistent`,
    `OPENAI_API_KEY=${secret}\nOPENAI_API_KEY=other`,
    `OPENAI_API_KEY="${secret}`,
    'HOST=0.0.0.0', 'PORT=-1', 'PORT=65536', 'PORT=3.5', 'STATIONPULSE_LLM_PROVIDER=unknown',
    'MAX_TELEMETRY_AGE_MS=0', 'MAX_VERIFICATION_CHECK_AGE_MS=Infinity',
    'DUPLICATE_REPORT_WINDOW_MS=9007199254740992', 'STATIONPULSE_LLM_TIMEOUT_MS=0.25',
    `GEMINI_API_KEY="${secret} space"`,
  ];
  for (const entry of rejected) {
    fs.writeFileSync(fixture, `STATIONPULSE_DB_PATH=${database}\n${entry}\n`, { mode: 0o600 });
    const result = run(fixture, {}, 'start');
    assert.equal(result.status, 1); assertNoDisclosure(result); assert.equal(result.stdout, '');
    assert.equal(fs.existsSync(database), false);
  }
  assert.deepEqual(fs.readdirSync(dir), ['fixture.env']);
});

test('configuration loader rejects missing, symlinked, oversized and invalid UTF-8 files', t => {
  const { dir, fixture } = workspace(t);
  let result = run(fixture); assert.equal(result.status, 1); assert.match(result.stderr, /Configuration file missing/);
  fs.writeFileSync(fixture, 'HOST=localhost\n');
  const linked = path.join(dir, 'linked.env'); fs.symlinkSync(fixture, linked);
  assert.equal(run(linked).status, 1);
  fs.writeFileSync(fixture, '#'.repeat(65537)); assert.equal(run(fixture).status, 1);
  fs.writeFileSync(fixture, Buffer.from([0xff, 0xfe, 0x3d])); assert.equal(run(fixture).status, 1);
});

test('configured server starts with the same active engine reported by preflight and health', async t => {
  const { fixture, database } = workspace(t);
  fs.writeFileSync(fixture, `HOST=127.0.0.1\nPORT=0\nSTATIONPULSE_DB_PATH=${database}\nSTATIONPULSE_LLM_PROVIDER=OPENAI\nOPENAI_API_KEY=${secret}\n`, { mode: 0o600 });
  const result = run(fixture); assert.equal(result.status, 0); assertNoDisclosure(result);
  const info = JSON.parse(result.stdout); assert.equal(info.effective_engine, 'llm-openai');
  const live = await liveConfigured(t, 'start', fixture);
  assert.equal(live.engine, info.effective_engine); assert.match(live.stdout, /Engine\s+: llm-openai/);
  assert.ok(fs.existsSync(database));
});

test('configured demo launcher forces offline mode and never creates the original configured database', async t => {
  const { fixture, database, dir } = workspace(t);
  fs.writeFileSync(fixture, `HOST=127.0.0.1\nPORT=0\nSTATIONPULSE_DB_PATH=${database}\nSTATIONPULSE_LLM_PROVIDER=GEMINI\nGEMINI_API_KEY=${secret}\n`, { mode: 0o600 });
  const live = await liveConfigured(t, 'demo', fixture);
  assert.equal(live.engine, 'deterministic-fallback'); assert.match(live.stdout, /external provider disabled/);
  assert.equal(fs.existsSync(database), false);
  assert.equal(fs.readdirSync(dir).filter(name => name.startsWith('stationpulse-generation-')).length, 1);
});

test('direct demo help and invalid arguments never create a simulation generation', t => {
  const { database, dir } = workspace(t);
  for (const [args, status] of [[['--help'], 0], [['--unknown'], 2], [['--help', '--unknown'], 2]]) {
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/start-demo.mjs', ...args], { cwd: repository, env: cleanEnv({ HOST: '127.0.0.1', PORT: '0', STATIONPULSE_DB_PATH: database }), encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, status); assert.match(result.stdout + result.stderr, /Usage: npm run demo/);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});

function isolatedProject(t) {
  const { dir } = workspace(t);
  const clone = path.join(dir, 'project');
  fs.mkdirSync(clone);
  fs.copyFileSync(path.join(repository, 'package.json'), path.join(clone, 'package.json'));
  fs.cpSync(path.join(repository, 'src'), path.join(clone, 'src'), { recursive: true });
  fs.mkdirSync(path.join(clone, 'docs'));
  fs.copyFileSync(path.join(repository, 'docs', 'recovery-contract.json'), path.join(clone, 'docs', 'recovery-contract.json'));
  fs.mkdirSync(path.join(clone, 'scripts'));
  for (const name of ['configured.mjs', 'start-demo.mjs']) fs.copyFileSync(path.join(repository, 'scripts', name), path.join(clone, 'scripts', name));
  const publicDir = path.join(clone, 'public'); fs.mkdirSync(publicDir);
  const alias = path.join(dir, 'public-alias'); fs.symlinkSync(publicDir, alias);
  const run = (args, env = {}) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { cwd: clone, env: cleanEnv(env), encoding: 'utf8', timeout: 5000 });
  return { dir, clone, alias, publicDir, run };
}

test('configuration files inside the served root or its ancestor symlink alias are rejected before parsing', t => {
  const { dir, alias, publicDir, run } = isolatedProject(t);
  const filename = `${secret}.env`;
  const served = path.join(publicDir, filename);
  fs.writeFileSync(served, `THIS_LINE_WOULD_FAIL_PARSING=${secret}\n`);
  for (const candidate of [served, path.join(alias, filename)]) {
    const result = run(['scripts/configured.mjs', 'check', '--config-file', candidate]);
    assert.equal(result.status, 1); assertNoDisclosure(result);
    assert.equal(result.stdout, ''); assert.match(result.stderr, /Configuration file must be outside the public directory/);
  }
  const linked = path.join(dir, 'linked.env'); fs.linkSync(served, linked);
  const linkedResult = run(['scripts/configured.mjs', 'check', '--config-file', linked]);
  assert.equal(linkedResult.status, 1); assertNoDisclosure(linkedResult); assert.match(linkedResult.stderr, /no symlink or hardlink/);
});

test('direct and configured launchers reject public database paths, including nonexistent descendants and symlink aliases, before writes', t => {
  const { dir, alias, publicDir, run } = isolatedProject(t);
  const input = path.join(dir, 'fixture.env');
  for (const target of [path.join(publicDir, 'missing', secret, 'stationpulse.db'), path.join(alias, 'missing', secret, 'stationpulse.db')]) {
    const env = { HOST: '127.0.0.1', PORT: '0', STATIONPULSE_DB_PATH: target };
    for (const args of [['src/server/index.js'], ['scripts/start-demo.mjs'], ['src/db/seed.js'], ['src/db/seed.js', '--reset']]) {
      const result = run(args, env);
      assert.equal(result.status, 1); assertNoDisclosure(result);
      assert.match(result.stderr, /Simulation database must be outside the public directory/);
      assert.deepEqual(fs.readdirSync(publicDir), []);
    }
    fs.writeFileSync(input, `HOST=127.0.0.1\nPORT=0\nSTATIONPULSE_DB_PATH="${target}"\n`);
    for (const action of ['check', 'start', 'demo']) {
      const result = run(['scripts/configured.mjs', action, '--config-file', input]);
      assert.equal(result.status, 1); assertNoDisclosure(result);
      assert.equal(result.stdout, ''); assert.match(result.stderr, /Simulation database must be outside the public directory/);
      assert.deepEqual(fs.readdirSync(publicDir), []);
    }
    const called = run(['--input-type=module', '-e', 'const {preflightSeedTarget, createFreshDemoGeneration} = await import("./src/db/seed.js"); for (const fn of [preflightSeedTarget,createFreshDemoGeneration]) { try { fn(process.argv[1]); process.exitCode=2; } catch(e) { console.error(e.message); } }', target]);
    assert.equal(called.status, 0); assertNoDisclosure(called); assert.equal(called.stderr.match(/Simulation database must be outside the public directory/g)?.length, 2);
    assert.deepEqual(fs.readdirSync(publicDir), []);
  }
});

test('canonical public root is protected even when itself a symlink and a private sibling remains valid', t => {
  const { dir, publicDir, run } = isolatedProject(t);
  const relocated = path.join(dir, 'served-target'); fs.renameSync(publicDir, relocated); fs.symlinkSync(relocated, publicDir);
  const input = path.join(dir, 'fixture.env');
  fs.writeFileSync(input, `STATIONPULSE_DB_PATH="${path.join(relocated, 'missing', 'stationpulse.db')}"\n`);
  const rejected = run(['scripts/configured.mjs', 'check', '--config-file', input]);
  assert.equal(rejected.status, 1); assert.match(rejected.stderr, /Simulation database must be outside the public directory/);
  fs.writeFileSync(input, `STATIONPULSE_DB_PATH="${path.join(dir, 'served-target-private', 'stationpulse.db')}"\n`);
  const accepted = run(['scripts/configured.mjs', 'check', '--config-file', input]);
  assert.equal(accepted.status, 0); assert.equal(JSON.parse(accepted.stdout).ok, true);
  assert.deepEqual(fs.readdirSync(relocated), []);
  assert.equal(fs.existsSync(path.join(dir, 'served-target-private')), false);
});


test('configuration with nonblank provider credentials rejects shared permissions even when the key is overridden or demo would clear it', t => {
  const { fixture, database, dir } = workspace(t);
  fs.writeFileSync(fixture, `HOST=127.0.0.1\nPORT=0\nSTATIONPULSE_DB_PATH="${database}"\nSTATIONPULSE_LLM_PROVIDER=none\nOPENAI_API_KEY=${secret}\n`, { mode: 0o600 });
  fs.chmodSync(fixture, 0o644);
  for (const action of ['check', 'start', 'demo']) {
    const result = run(fixture, { OPENAI_API_KEY: '' }, action);
    assert.equal(result.status, 1); assertNoDisclosure(result); assert.match(result.stderr, /Configuration file containing provider credentials must be owner-only/);
    assert.deepEqual(fs.readdirSync(dir), ['fixture.env']);
  }
  fs.chmodSync(fixture, 0o400);
  const readOnly = run(fixture, { OPENAI_API_KEY: '' });
  assert.equal(readOnly.status, 0); assertNoDisclosure(readOnly);
  fs.chmodSync(fixture, 0o600);
  const privateFile = run(fixture);
  assert.equal(privateFile.status, 0); assertNoDisclosure(privateFile);
});

test('local model configuration preflights without credentials, network or database access',t=>{
  const { fixture, database } = workspace(t);
  fs.writeFileSync(fixture,`STATIONPULSE_DB_PATH=${database}\nSTATIONPULSE_LLM_PROVIDER=OLLAMA\n`,{mode:0o600});
  const result=run(fixture);
  assert.equal(result.status,0);
  const info=JSON.parse(result.stdout);
  assert.equal(info.configured_provider,'ollama');
  assert.equal(info.effective_engine,'llm-ollama');
  assert.equal(info.credential_status,'not-required');
  assert.equal(info.provider_network_test,'not-run');
  assert.equal(fs.existsSync(database),false);
});
