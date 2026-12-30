import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertOutsidePublicPath } from '../src/shared/local-path-policy.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const limit = 32768;
const fields = Object.freeze({
  equipment_scope: {
    jurisdiction_ref: 'ref', equipment_model_ref: 'ref', firmware_revision_ref: 'ref',
    installation_scope_ref: 'ref', applicable_requirements_ref: 'ref', requirements_matrix_sha256: 'digest',
  },
  independent_assessment: {
    certification_body_ref: 'ref', accreditation_scope_ref: 'ref', certificate_ref: 'ref',
    certificate_sha256: 'digest', assessment_scope_ref: 'ref',
    certificate_issued_date: 'date', certificate_valid_until_date: 'date',
  },
  operational_approval: {
    accountable_owner_role_ref: 'ref', approval_record_ref: 'ref', approval_record_sha256: 'digest',
    approved_scope_ref: 'ref', operational_approval_date: 'date',
  },
});

function exactObject(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function duplicateObjectKeys(text) {
  const tokens = [...text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}:,\[\]]/g)].map(match => match[0]);
  const names = new Set();
  for (let index = 0; index + 1 < tokens.length; index++) {
    if (!tokens[index].startsWith('"') || tokens[index + 1] !== ':') continue;
    const name = JSON.parse(tokens[index]);
    if (names.has(name)) return true;
    names.add(name);
  }
  return false;
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value + 'T00:00:00.000Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function validField(value, type) {
  if (value === null) return true;
  if (typeof value !== 'string') return false;
  if (type === 'digest') return /^[a-f0-9]{64}$/.test(value) && !/^0+$/.test(value);
  if (type === 'date') return validDate(value);
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) &&
    !/^(?:sk-|gh[pousr]_|github_pat_|AIza|eyJ)/i.test(value);
}

function readIndex(filename) {
  const publicDir = path.join(root, 'public');
  assertOutsidePublicPath(filename, publicDir, 'Evidence index');
  let fd;
  try {
    fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    const current = fs.lstatSync(filename);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || !current.isFile() ||
        stat.dev !== current.dev || stat.ino !== current.ino) throw new Error('invalid evidence file');
    assertOutsidePublicPath(filename, publicDir, 'Evidence index');
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = fs.readSync(fd, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > limit) throw new Error('oversized evidence file');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
    const value = JSON.parse(text);
    if (duplicateObjectKeys(text)) throw new Error('duplicate evidence key');
    return value;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function checkIndex(value, today = new Date().toISOString().slice(0, 10)) {
  if (!exactObject(value, ['schema_version', ...Object.keys(fields)]) || value.schema_version !== 1) throw new Error('invalid evidence schema');
  const missing = [];
  for (const [section, required] of Object.entries(fields)) {
    if (!exactObject(value[section], Object.keys(required))) throw new Error('invalid evidence section');
    for (const [name, type] of Object.entries(required)) {
      const field = value[section][name];
      if (!validField(field, type)) throw new Error('invalid evidence field');
      if (field === null) missing.push(section + '.' + name);
    }
  }
  const { certificate_issued_date: issued, certificate_valid_until_date: expires } = value.independent_assessment;
  const approved = value.operational_approval.operational_approval_date;
  const flags = [];
  if (issued && issued > today) flags.push('ISSUED_DATE_IN_FUTURE');
  if (expires && expires < today) flags.push('CERTIFICATE_DATE_EXPIRED');
  if (issued && expires && expires < issued) flags.push('CERTIFICATE_DATE_ORDER_INVALID');
  if (approved && approved > today) flags.push('APPROVAL_DATE_IN_FUTURE');
  if (issued && approved && approved < issued) flags.push('APPROVAL_BEFORE_CERTIFICATE');
  if (expires && approved && approved > expires) flags.push('APPROVAL_AFTER_CERTIFICATE_EXPIRY');
  return {
    status: 'BLOCKED_INDEPENDENT_REVIEW_REQUIRED',
    index_status: missing.length ? 'incomplete' : flags.length ? 'date-review-required' : 'metadata-complete-unverified',
    missing_fields: missing,
    validation_flags: flags,
    certificate_verified: false,
    assessor_independence_verified: false,
    operational_approval_verified: false,
    competent_independent_assessor_required: true,
    separate_operational_approval_required: true,
    hardware_enabled: false,
    production_ready: false,
  };
}

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--evidence' || !args[1])) {
  console.error('Usage: node scripts/check-equipment-readiness.mjs [--evidence <private-index-file>]');
  process.exitCode = 2;
} else {
  try {
    const filename = args.length ? path.resolve(args[1]) : path.join(root, 'docs', 'equipment-readiness.example.json');
    console.log(JSON.stringify(checkIndex(readIndex(filename)), null, 2));
    process.exitCode = 1;
  } catch {
    console.error(JSON.stringify({
      status: 'BLOCKED_INVALID_EVIDENCE_INDEX',
      certificate_verified: false,
      operational_approval_verified: false,
      competent_independent_assessor_required: true,
      separate_operational_approval_required: true,
      hardware_enabled: false,
      production_ready: false,
      error: 'Use the strict private evidence index schema. File must be readable, unaliased, UTF-8, outside public/, and at most 32 KiB. No evidence values were logged.',
    }, null, 2));
    process.exitCode = 2;
  }
}
