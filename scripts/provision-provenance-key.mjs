import fs from 'node:fs';
import { randomBytes } from 'node:crypto';

const file = process.argv[2];
if (!file || process.argv.length !== 3) {
  console.error('Usage: node scripts/provision-provenance-key.mjs <key-file>');
  process.exit(2);
}
const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
try {
  fs.writeFileSync(fd, `${randomBytes(32).toString('hex')}\n`);
} finally { fs.closeSync(fd); }
console.log('Provenance key provisioned (0600). Keep it outside the database directory; back it up with the anchor file.');
