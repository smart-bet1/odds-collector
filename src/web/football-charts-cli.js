import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { archiveUrl, backfillFootballCharts, backfillFootballChartsSample } from './football-charts.js';
import { createWebStore, prepareWebSchema } from './store.js';

export async function runFootballChartsBackfill(args, env) {
  const { values: { sample, archive } } = parseArgs({
    args,
    options: { sample: { type: 'boolean' }, archive: { type: 'string' } },
  });
  if (Boolean(sample) === Boolean(archive)) {
    throw new Error('Usage: job-cli.js web-backfill --sample | --archive PATH');
  }
  const database = z.url({ protocol: /^postgres(ql)?$/ }).safeParse(env.ODDS_DATABASE_URL);
  if (!database.success) throw new Error('Set ODDS_DATABASE_URL');

  const pool = new pg.Pool({ connectionString: database.data, connectionTimeoutMillis: 10000 });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    await prepareWebSchema(pool);
    const store = createWebStore(pool);
    const result = sample
      ? await backfillFootballChartsSample(store, controller.signal)
      : await backfillFootballCharts(store, resolve(archive), archiveUrl, controller.signal);
    console.log(JSON.stringify({ event: 'web_football_charts_backfill', ...result }));
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await pool.end();
  }
}
