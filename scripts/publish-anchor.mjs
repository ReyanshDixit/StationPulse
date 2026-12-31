import { initDatabase } from '../src/db/database.js';
import { publishAuditAnchor } from '../src/db/anchor-hook.js';

const dbPath = process.env.STATIONPULSE_DB_PATH;
if (!dbPath) { console.error('STATIONPULSE_DB_PATH is required.'); process.exit(2); }
const db = initDatabase(dbPath);
try {
  const result = await publishAuditAnchor(db);
  console.log(JSON.stringify(result));
  if (!result.anchored) process.exit(1);
} finally { db.close(); }
