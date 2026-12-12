import { parseArgs } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { backfillAsianHandicap, createAsianOddsArchive } from './asian-odds-portal-archive.ts';
import { day } from './observation.ts';
import { createWebStore } from './store.ts';

async function main() {
  const { values } = parseArgs({
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      apply: { type: 'boolean' },
      'zero-only': { type: 'boolean', default: false },
    },
  });
  const dates = z.object({ from: z.iso.date(), to: z.iso.date() }).safeParse(values);
  if (!dates.success || dates.data.from > dates.data.to || dates.data.to >= day(new Date())) {
    throw new Error('Supply --from and --to as an inclusive historical UTC date range');
  }
  const database = z.url({ protocol: /^postgres(ql)?$/ }).safeParse(process.env.ODDS_DATABASE_URL);
  if (!database.success) throw new Error('Set ODDS_DATABASE_URL');

  const apply = values.apply ?? false;
  const connection = new URL(database.data);
  const options = [connection.searchParams.get('options'), '-c statement_timeout=15000'];
  if (!apply) options.push('-c default_transaction_read_only=on');
  connection.searchParams.set('options', options.filter(Boolean).join(' '));
  const pool = new pg.Pool({
    connectionString: connection.href,
    max: 1,
    connectionTimeoutMillis: 10000,
  });
  try {
    const report = await backfillAsianHandicap(createAsianOddsArchive(), createWebStore(pool), {
      start: dates.data.from, end: dates.data.to, apply, zeroOnly: values['zero-only'],
      signal: AbortSignal.timeout(240000),
    });
    console.log(JSON.stringify(report));
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(JSON.stringify({ event: 'asian_handicap_backfill_failed', error: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 1;
});
