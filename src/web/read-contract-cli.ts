import { parseArgs } from 'node:util';
import pg from 'pg';
import { publishReadContract } from './read-contract.ts';

async function main() {
  const { values } = parseArgs({
    options: {
      owner: { type: 'string' },
      reader: { type: 'string' },
      'asian-handicap-zero': { type: 'boolean', default: false },
      'local-handicap-zero': { type: 'boolean', default: false },
    },
  });
  const connectionString = process.env.ODDS_ADMIN_DATABASE_URL;
  const { owner, reader } = values;
  if (!connectionString || !owner || !reader) {
    throw new Error('Set ODDS_ADMIN_DATABASE_URL and pass --owner and --reader');
  }
  const db = new pg.Client({ connectionString });
  await db.connect();
  try {
    await publishReadContract(db, {
      owner, reader, asianHandicapZero: values['asian-handicap-zero'], localHandicapZero: values['local-handicap-zero'],
    });
    console.log('Published odds_read_v1');
  } finally {
    await db.end();
  }
}

main().catch((error: unknown) => {
  console.error(`Could not publish odds_read_v1: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
