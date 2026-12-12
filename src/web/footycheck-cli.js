import { parseArgs } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { collectFootyCheck } from './footycheck-ingest.js';
import { createFootyCheckProvider } from './footycheck.js';
import { createWebStore } from './store.js';

export async function runFootyCheck(env, args) {
  const { values } = parseArgs({ args, options: {
    from: { type: 'string' }, to: { type: 'string' }, apply: { type: 'boolean', default: false },
  } });
  const { from, to, apply } = z.object({ from: z.iso.date(), to: z.iso.date(), apply: z.boolean() }).parse(values);
  if (from > to) throw new Error('FootyCheck --from must not be after --to');
  const connection = new URL(z.url({ protocol: /^postgres(ql)?$/ }).parse(env.ODDS_DATABASE_URL));
  if (!apply) {
    const options = [connection.searchParams.get('options'), '-c default_transaction_read_only=on'];
    connection.searchParams.set('options', options.filter(Boolean).join(' '));
  }
  const pool = new pg.Pool({ connectionString: connection.href, max: 1, connectionTimeoutMillis: 10000 });
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    return await collectFootyCheck(createFootyCheckProvider(), createWebStore(pool), from, to, {
      signal: controller.signal, dryRun: !apply,
    });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await pool.end();
  }
}
