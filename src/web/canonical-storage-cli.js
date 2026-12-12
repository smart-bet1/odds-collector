import { parseArgs } from 'node:util';
import pg from 'pg';
import { transferCanonicalStorage } from './canonical-storage.js';

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      owner: { type: 'string' },
      reader: { type: 'string' },
      'legacy-owner': { type: 'string' },
    },
  });
  const connectionString = process.env.ODDS_ADMIN_DATABASE_URL;
  if (!connectionString || positionals.length !== 1 || !values.owner || !values.reader || !values['legacy-owner']) {
    throw new Error('Set ODDS_ADMIN_DATABASE_URL and pass the direction, --owner, --reader and --legacy-owner');
  }
  const db = new pg.Client({ connectionString });
  try {
    await db.connect();
    await transferCanonicalStorage(db, {
      direction: positionals[0], owner: values.owner, reader: values.reader, legacyOwner: values['legacy-owner'],
    });
    console.log(`Transferred canonical storage ${positionals[0]}`);
  } finally {
    await db.end();
  }
} catch (error) {
  console.error(`Could not transfer canonical storage: ${error.message}`);
  process.exitCode = 1;
}
