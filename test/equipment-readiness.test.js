import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url));
const script = path.join(root, 'scripts', 'check-equipment-readiness.mjs');
const template = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'equipment-readiness.example.json'), 'utf8'));
const marker = 'FIXTURE_UNVERIFIED_REFERENCE';

function run(args = []) {
  const output = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', cwd: root, timeout: 5000 });
  assert.equal(output.signal, null);
  assert.equal(output.error, undefined);
  return output;
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stationpulse-equipment-index-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let index = 0;
  return { dir, write(value) {
    const filename = path.join(dir, 'fixture-' + (++index) + '.json');
    fs.writeFileSync(filename, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
    return filename;
  } };
}

function fullFixture() {
  const value = structuredClone(template);
  for (const section of Object.keys(value).filter(key => key !== 'schema_version')) {
    for (const field of Object.keys(value[section])) {
      value[section][field] = field.endsWith('_sha256') ? 'a'.repeat(64) :
        field.endsWith('_date') ? '2000-01-01' : marker;
    }
  }
  value.independent_assessment.certificate_valid_until_date = '2099-12-31';
  value.operational_approval.operational_approval_date = '2001-01-01';
  return value;
}

function assertBlocked(result) {
  assert.equal(result.status, 1);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.includes(marker), false);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'BLOCKED_INDEPENDENT_REVIEW_REQUIRED');
  assert.equal(report.certificate_verified, false);
  assert.equal(report.assessor_independence_verified, false);
  assert.equal(report.operational_approval_verified, false);
  assert.equal(report.competent_independent_assessor_required, true);
  assert.equal(report.separate_operational_approval_required, true);
  assert.equal(report.hardware_enabled, false);
  assert.equal(report.production_ready, false);
  return report;
}

function assertInvalid(result) {
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.includes(marker), false);
  const report = JSON.parse(result.stderr);
  assert.equal(report.status, 'BLOCKED_INVALID_EVIDENCE_INDEX');
  assert.equal(report.certificate_verified, false);
  assert.equal(report.operational_approval_verified, false);
  assert.equal(report.hardware_enabled, false);
  assert.equal(report.production_ready, false);
}

test('default evidence template has only blank values and blocks equipment readiness', () => {
  const report = assertBlocked(run());
  assert.equal(report.index_status, 'incomplete');
  assert.equal(report.missing_fields.length, 18);
  assert.deepEqual(report.validation_flags, []);
  for (const section of Object.keys(template).filter(key => key !== 'schema_version')) {
    assert.equal(Object.values(template[section]).every(value => value === null), true);
  }
});

test('fully populated synthetic metadata cannot certify equipment or approve operation', t => {
  const f = fixture(t);
  const filename = f.write(fullFixture());
  const before = fs.readFileSync(filename);
  const report = assertBlocked(run(['--evidence', filename]));
  assert.equal(report.index_status, 'metadata-complete-unverified');
  assert.deepEqual(report.missing_fields, []);
  assert.deepEqual(report.validation_flags, []);
  assert.deepEqual(fs.readFileSync(filename), before);
});

test('index with expired or inconsistent certificate and approval dates cannot pass', t => {
  const f = fixture(t);
  const data = fullFixture();
  data.independent_assessment.certificate_issued_date = '2099-01-01';
  data.independent_assessment.certificate_valid_until_date = '2000-01-01';
  data.operational_approval.operational_approval_date = '2001-01-01';
  const report = assertBlocked(run(['--evidence', f.write(data)]));
  assert.equal(report.index_status, 'date-review-required');
  assert.deepEqual(report.validation_flags.sort(), [
    'ISSUED_DATE_IN_FUTURE', 'CERTIFICATE_DATE_EXPIRED', 'CERTIFICATE_DATE_ORDER_INVALID',
    'APPROVAL_BEFORE_CERTIFICATE', 'APPROVAL_AFTER_CERTIFICATE_EXPIRY',
  ].sort());
});

test('malformed, incomplete-schema, duplicate, forged pass flag, or arbitrary fields are rejected without echoing values', t => {
  const f = fixture(t);
  const extra = fullFixture();
  extra.certificate_verified = true;
  const missing = fullFixture();
  delete missing.operational_approval.approval_record_ref;
  const badDigest = fullFixture();
  badDigest.independent_assessment.certificate_sha256 = '0'.repeat(64);
  const badDate = fullFixture();
  badDate.independent_assessment.certificate_issued_date = '2024-02-30';
  const credentialLike = fullFixture();
  credentialLike.operational_approval.approval_record_ref = 'sk-FIXTURE_NOT_A_KEY';
  const duplicate = JSON.stringify(fullFixture()).replace('"schema_version":1', '"schema_version":1,"schema_versio\\u006e":1');
  for (const value of [extra, missing, duplicate, badDigest, badDate, credentialLike, '{', '[]']) {
    assertInvalid(run(['--evidence', f.write(value)]));
  }
});

test('absent, oversized, symlink, hardlink and public-directory evidence paths fail closed', t => {
  const f = fixture(t);
  const original = f.write(fullFixture());
  const symlink = path.join(f.dir, 'alias.json');
  const hardlink = path.join(f.dir, 'hardlink.json');
  fs.symlinkSync(original, symlink);
  fs.linkSync(original, hardlink);
  const oversized = f.write(' '.repeat(32769));
  for (const filename of [path.join(f.dir, 'absent.json'), oversized, symlink, hardlink, path.join(root, 'public', 'absent-index.json')]) {
    assertInvalid(run(['--evidence', filename]));
  }
});
