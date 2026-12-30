import fs from 'node:fs';
import path from 'node:path';
import { assertOutsidePublicPath, resolveExistingAncestors } from './local-path-policy.js';

const MARKER = '.stationpulse-organization.json';
const newMarkers = new Set();

function statIfPresent(file) {
  try { return fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function assertNoOrganizationAncestor(parent) {
  let current = parent;
  while (true) {
    if (statIfPresent(path.join(current, MARKER))) throw new Error('Organization database directory cannot be opened in simulation or nested organization modes.');
    const next = path.dirname(current);
    if (next === current) return;
    current = next;
  }
}

export function assertSimulationStorage(dbPath) {
  if (dbPath === ':memory:') return;
  try { assertNoOrganizationAncestor(path.dirname(resolveExistingAncestors(dbPath))); }
  catch (error) {
    if (error.message.startsWith('Organization database directory')) throw error;
    throw new Error('Simulation database path could not be safely resolved.');
  }
}

function readMarker(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd), current = fs.lstatSync(file);
    if (!privateFile(stat) || !current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino || stat.size > 1024) throw new Error();
    const bytes = Buffer.alloc(1025);
    const size = fs.readSync(fd, bytes, 0, bytes.length, null);
    if (size > 1024) throw new Error();
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
    if (!data || Object.keys(data).length !== 2 || data.version !== 1 || typeof data.database !== 'string') throw new Error();
    return data;
  } catch { throw new Error('Organization storage marker is invalid; do not bypass it.'); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function privateFile(stat) {
  return Boolean(stat?.isFile() && stat.nlink === 1 && typeof process.getuid === 'function' && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600);
}

export function privateDirectory(stat) {
  return Boolean(stat?.isDirectory() && typeof process.getuid === 'function' && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700);
}

export function organizationStorage({ dbPath, publicDir, authFile, initialize = false, allowUnmarked = false }) {
  if (!dbPath || dbPath === ':memory:') throw new Error('Organization storage requires an explicit private disk database.');
  assertOutsidePublicPath(dbPath, publicDir, 'Organization database');
  assertOutsidePublicPath(authFile, publicDir, 'Organization account file');
  let parent, database, marker, authCanonical;
  try {
    parent = fs.realpathSync.native(path.dirname(path.resolve(dbPath)));
    if (!privateDirectory(fs.lstatSync(parent))) throw new Error();
    database = path.join(parent, path.basename(dbPath));
    marker = path.join(parent, MARKER);
    authCanonical = fs.realpathSync.native(authFile);
    if (database === authCanonical || database === marker || authCanonical === marker) throw new Error();
    assertNoOrganizationAncestor(path.dirname(parent));
  } catch { throw new Error('Organization storage requires a dedicated existing owner-only directory (0700) and separate private account file.'); }
  const markerStat = statIfPresent(marker), existing = statIfPresent(database);
  if (markerStat) {
    const data = readMarker(marker);
    if (data.database !== path.basename(database) || (existing && !privateFile(existing))) throw new Error('Organization storage marker or database ownership does not match this configuration.');
    const fresh = newMarkers.delete(database);
    if (!existing && !fresh) throw new Error('Organization database is missing behind its existing storage marker; preserve the directory and require manual recovery.');
    if (existing && fresh) throw new Error('Organization database appeared during initialization; preserve the directory and require manual recovery.');
    return { state: 'marked', dbPath: database, fresh };
  }
  if (!initialize && !allowUnmarked) throw new Error('Organization storage is not initialized; use npm run organization:start with the explicit configuration.');
  const permitted = path.dirname(authCanonical) === parent ? path.basename(authCanonical) : null;
  if (existing || fs.readdirSync(parent).some(name => name !== permitted)) throw new Error('Organization storage must start in a new empty private directory (only its account file may be present).');
  if (!initialize) return { state: 'new', dbPath: database };
  let fd;
  try {
    fd = fs.openSync(marker, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, `${JSON.stringify({ version: 1, database: path.basename(database) })}\n`);
    fs.fsyncSync(fd);
  } catch { throw new Error('Organization storage marker could not be initialized; preserve the directory and inspect it before retrying.'); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  newMarkers.add(database);
  return { state: 'marked', dbPath: database };
}
