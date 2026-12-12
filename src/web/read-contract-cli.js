import { parseArgs } from 'node:util';
import pg from 'pg';
import { publishReadContract } from './read-contract.js';

async function main() {
  const { values } = parseArgs({
    options: {
      owner: { type: 'string' },
      reader: { type: 'string' },
      'asian-handicap-zero': { type: 'boolean' },
    },
  });
  const connectionString = process.env.ODDS_ADMIN_DATABASE_URL;
  if (!connectionString || !values.owner || !values.reader) {
    throw new Error('Set ODDS_ADMIN_DATABASE_URL and pass --owner and --reader');
  }
  const db = new pg.Client({ connectionString });
  await db.connect();
  try {
    await publishReadContract(db, { ...values, asianHandicapZero: values['asian-handicap-zero'] });
    console.log('Published odds_read_v1');
  } finally {
    await db.end();
  }
}

main().catch((error) => {
  console.error(`Could not publish odds_read_v1: ${error.message}`);
  process.exitCode = 1;
});
