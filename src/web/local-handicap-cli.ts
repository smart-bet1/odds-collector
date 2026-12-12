import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { readLocalHandicap } from './local-handicap.ts';
import { createWebStore } from './store.ts';

// The blended SQLite export does not distinguish the opening and closing phase.
const auditedCsv = '219b445f8fb775501b99d1ad92767551c3e3f7fc9f1df35d752bcab36b445729';
const auditedArchive = 'bac556c56498fb9b51d9fe9180ef9da111c6be646b5cb4e713b2ed58daae61a0';

async function main() {
  const { values } = parseArgs({
    options: {
      sqlite: { type: 'string' },
      csv: { type: 'string' },
      apply: { type: 'boolean', default: false },
    },
  });
  const database = z.url({ protocol: /^postgres(ql)?$/ }).safeParse(process.env.ODDS_DATABASE_URL);
  if (!database.success || !values.sqlite) throw new Error('Set ODDS_DATABASE_URL and pass --sqlite');

  const csv = await readFile(values.csv ?? new URL('../../backfills/handicap-candidates.csv', import.meta.url), 'utf8');
  const { candidates, offers, rejected } = readLocalHandicap(csv, values.sqlite);
  if (offers.some(({ quote_phase }) => quote_phase === 'closing')) {
    const csvHash = createHash('sha256').update(csv.replaceAll('\r\n', '\n')).digest('hex');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(values.sqlite)) hash.update(chunk);
    if (csvHash !== auditedCsv || hash.digest('hex') !== auditedArchive) {
      throw new Error('Use the audited CSV and football-history.sqlite to import Football Charts closing prices');
    }
  }

  const pool = new pg.Pool({
    connectionString: database.data,
    max: 1,
    connectionTimeoutMillis: 10000,
    statement_timeout: 30000,
  });
  try {
    const { unmatched, ...report } = await createWebStore(pool).saveLocalHandicap(offers, values.apply);
    console.log(JSON.stringify({ candidates, ...report, rejected, unmatched }));
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(`Local handicap backfill failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
