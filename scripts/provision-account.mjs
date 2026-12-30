import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, scryptSync } from 'node:crypto';
import { assertOutsidePublicPath } from '../src/shared/local-path-policy.js';
import { privateDirectory, privateFile } from '../src/shared/organization-storage.js';

const roles = new Set(['ops', 'partner', 'technician', 'driver']);
const usernamePattern = /^[a-z][a-z0-9._-]{1,63}$/;
const maxFileBytes = 32768;
const maxAccounts = 64;
const maxPasswordBytes = 128;
const requiredPasswordCharacters = 15;
const usage = 'Usage: npm run organization:account -- --file <private accounts.json> --username <account> --role <ops|partner|technician|driver>; pass password via secure stdin.';

function parseArgs(args) {
  if (args.length !== 6) throw new Error(usage);
  const values = Object.create(null);
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    if (!['--file', '--username', '--role'].includes(flag) || Object.hasOwn(values, flag) || !args[i + 1]) throw new Error(usage);
    values[flag] = args[i + 1];
  }
  if (!usernamePattern.test(values['--username'] || '') || !roles.has(values['--role'])) throw new Error('Invalid account identifier or role.');
  return { file: values['--file'], username: values['--username'], role: values['--role'] };
}

function readPassword() {
  if (process.stdin.isTTY) throw new Error('Password input must be piped from a hidden prompt or password manager; do not place it on the command line.');
  const input = Buffer.alloc(maxPasswordBytes + 3);
  try {
    let total = 0;
    while (total < input.length) {
      const count = fs.readSync(0, input, total, input.length - total, null);
      if (!count) break;
      total += count;
    }
    if (total && input[total - 1] === 10) { total--; if (total && input[total - 1] === 13) total--; }
    if (total > maxPasswordBytes) throw new Error();
    const password = input.subarray(0, total);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(password);
    if ([...text].length < requiredPasswordCharacters || /[\x00-\x1f\x7f]/.test(text)) throw new Error();
    return Buffer.from(password);
  } catch { throw new Error('Password must contain at least 15 characters and at most 128 UTF-8 bytes, without control characters.'); }
  finally { input.fill(0); }
}

function existingFile(file) {
  try { return fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function readAccounts(file, previous) {
  if (!previous) return [];
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!privateFile(stat) || stat.dev !== previous.dev || stat.ino !== previous.ino || stat.size > maxFileBytes) throw new Error();
    const bytes = Buffer.alloc(maxFileBytes + 1);
    let total = 0;
    while (total < bytes.length) {
      const count = fs.readSync(fd, bytes, total, bytes.length - total, null);
      if (!count) break;
      total += count;
    }
    if (total > maxFileBytes) throw new Error();
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total)));
    if (!data || Object.keys(data).length !== 2 || data.version !== 1 || !Array.isArray(data.accounts) || data.accounts.length < 1 || data.accounts.length > maxAccounts) throw new Error();
    const seen = new Set();
    for (const record of data.accounts) {
      if (!record || Object.keys(record).length !== 4 || typeof record.username !== 'string' || !usernamePattern.test(record.username) || !roles.has(record.role) || typeof record.salt !== 'string' || !/^[a-fA-F0-9]{32}$/.test(record.salt) || typeof record.password_hash !== 'string' || !/^[a-fA-F0-9]{128}$/.test(record.password_hash) || seen.has(record.username)) throw new Error();
      seen.add(record.username);
    }
    if (!data.accounts.some(record => record.role === 'ops')) throw new Error();
    return data.accounts;
  } catch { throw new Error('Existing account file is invalid, unsafe, oversized or has incorrect private permissions; it was not modified.'); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function provision({ file: supplied, username, role }) {
  const publicDir = fileURLToPath(new URL('../public', import.meta.url));
  assertOutsidePublicPath(supplied, publicDir, 'Organization account file');
  let parent, file;
  try {
    parent = fs.realpathSync.native(path.dirname(path.resolve(supplied)));
    if (!privateDirectory(fs.lstatSync(parent))) throw new Error();
    file = path.join(parent, path.basename(supplied));
  } catch { throw new Error('Account file requires an existing owner-only private directory (0700).'); }
  const lock = path.join(parent, `.${path.basename(file)}.provision.lock`);
  let lockFd, tmpDir, password;
  try {
    try { lockFd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600); }
    catch { throw new Error('Account provisioning lock unavailable; preserve existing file and retry after inspection.'); }
    const previous = existingFile(file);
    const accounts = readAccounts(file, previous);
    if (accounts.some(record => record.username === username)) throw new Error('Account already exists; existing credentials were not changed.');
    if (accounts.length === 0 && role !== 'ops') throw new Error('Account provisioning must begin with an ops account.');
    if (accounts.length >= maxAccounts) throw new Error('Account count limit reached.');
    password = readPassword();
    const salt = randomBytes(16);
    const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
    const output = JSON.stringify({ version: 1, accounts: [...accounts, { username, role, salt: salt.toString('hex'), password_hash: hash.toString('hex') }] }, null, 2) + '\n';
    if (Buffer.byteLength(output) > maxFileBytes) throw new Error('Account file size limit reached.');
    tmpDir = fs.mkdtempSync(path.join(parent, '.stationpulse-account-'));
    fs.chmodSync(tmpDir, 0o700);
    const outputFile = path.join(tmpDir, 'accounts.json');
    const fd = fs.openSync(outputFile, 'wx', 0o600);
    try { fs.writeFileSync(fd, output); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const current = existingFile(file);
    if ((!previous && current) || (previous && (!privateFile(current) || current.dev !== previous.dev || current.ino !== previous.ino))) throw new Error('Existing account file changed during provisioning; retry after inspection.');
    fs.renameSync(outputFile, file);
    console.log(JSON.stringify({ ok: true, role, accounts: accounts.length + 1, password_stored: 'scrypt-hash-only', restart_required: true }));
  } finally {
    password?.fill(0);
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    if (lockFd !== undefined) { fs.closeSync(lockFd); fs.unlinkSync(lock); }
  }
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') console.log(usage);
  else { process.umask(0o077); provision(parseArgs(args)); }
} catch (error) {
  const known = /^(?:Usage: |Invalid account |Organization account file |Account file requires |Account provisioning |Existing account file |Account already exists|Account count limit|Password |Account file size limit)/.test(error?.message || '');
  console.error(known ? error.message : 'Account provisioning failed safely; inspect the private directory and permissions without exposing credentials.');
  process.exitCode = 1;
}
