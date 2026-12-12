import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { archiveUrl, backfillFootballCharts, backfillFootballChartsSample } from './football-charts.js';
import { createWebStore, prepareWebSchema } from './store.js';

async function main() {
  const { values: { sample, archive, apply = false } } = parseArgs({
    options: { sample: { type: 'boolean' }, archive: { type: 'string' }, apply: { type: 'boolean' } },
  });
  if (Boolean(sample) === Boolean(archive)) {
    throw new Error('Usage: npm run web:backfill -- (--sample | --archive PATH) [--apply]');
  }
  const database = z.url({ protocol: /^postgres(ql)?$/ }).safeParse(process.env.ODDS_DATABASE_URL);
  if (!database.success) throw new Error('Set ODDS_DATABASE_URL');

  const connection = new URL(database.data);
  if (!apply) {
    const options = [connection.searchParams.get('options'), '-c default_transaction_read_only=on'];
    connection.searchParams.set('options', options.filter(Boolean).join(' '));
  }
  const pool = new pg.Pool({ connectionString: connection.href, connectionTimeoutMillis: 10000 });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (apply) await prepareWebSchema(pool);
    const store = createWebStore(pool);
    const result = sample
      ? await backfillFootballChartsSample(store, controller.signal, { apply })
      : await backfillFootballCharts(store, resolve(archive), archiveUrl, controller.signal, { apply });
    console.log(JSON.stringify({ event: 'web_football_charts_backfill', applied: apply, ...result }));
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await pool.end();
  }
}

main().catch((error) => {
  console.error(JSON.stringify({ event: 'web_football_charts_backfill_failed', error: error.message }));
  process.exitCode = 1;
});
