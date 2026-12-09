import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { checkHealth, runJob } from './jobs.js';
import { openStore } from './store.js';

async function main() {
  const [name, ...extra] = process.argv.slice(2);
  if (name === 'web' && !extra.length) {
    const { startWebWorker } = await import('./web/worker.js');
    await startWebWorker(process.env);
    return;
  }
  if (name === 'web-backfill') {
    const { runFootballChartsBackfill } = await import('./web/football-charts-cli.js');
    await runFootballChartsBackfill(extra, process.env);
    return;
  }
  if (!['line', 'results', 'health'].includes(name) || extra.length) {
    throw new Error('Usage: job-cli.js line|results|health|web|web-backfill');
  }

  const key = process.env.API_FOOTBALL_KEY?.trim();
  if (name !== 'health' && !key) throw new Error('Set API_FOOTBALL_KEY');
  const dbPath = process.env.COLLECTOR_DB || 'data/football.sqlite';
  const maxAgeMinutes = Number(process.env.COLLECTOR_MAX_AGE_MINUTES ?? '240');
  if (name === 'health' && (!Number.isFinite(maxAgeMinutes) || maxAgeMinutes <= 0)) {
    throw new Error('COLLECTOR_MAX_AGE_MINUTES must be positive');
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const db = openStore(dbPath);
  try {
    if (name === 'health') {
      for (const status of checkHealth(db, new Date(), maxAgeMinutes)) {
        if (status.stale || status.lastError) {
          console.error(JSON.stringify(status));
          process.exitCode = 1;
        } else {
          console.log(JSON.stringify(status));
        }
      }
      return;
    }
    console.log(JSON.stringify(await runJob(db, name, { key })));
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error(JSON.stringify({ event: 'job_failed', job: process.argv[2], error: error.message }));
  process.exitCode = 1;
});
