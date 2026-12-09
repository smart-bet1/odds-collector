import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { z } from 'zod';
import { backfillFootballChartsSample } from './football-charts.js';
import { registerWebJobs } from './jobs.js';
import { day } from './observation.js';
import { createOddsHistoryProvider } from './odds-history.js';
import { createPrimaTipsProvider } from './primatips.js';
import { createSgoddsProvider } from './sgodds.js';
import { createWebStore, prepareWebSchema } from './store.js';

const config = z.object({
  ODDS_DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  ODDS_WEB_PROVIDER: z.enum(['primatips', 'odds-history', 'sgodds']).default('primatips'),
  ODDS_WEB_ARCHIVE_DATE: z.iso.date().optional(),
  ODDS_WEB_FOOTBALL_CHARTS_SAMPLE: z.enum(['true', 'false']).default('false'),
  ODDS_WEB_ODDS_HISTORY_AH_ZERO: z.enum(['true', 'false']).default('false'),
});

const providers = {
  primatips: createPrimaTipsProvider,
  'odds-history': createOddsHistoryProvider,
  sgodds: createSgoddsProvider,
};

const singaporeCalendar = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Singapore',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function readWebConfig(env, now = new Date()) {
  const parsed = config.safeParse({
    ...env,
    ODDS_WEB_ARCHIVE_DATE: env.ODDS_WEB_ARCHIVE_DATE || undefined,
  });
  if (!parsed.success) {
    throw new Error(
      `Invalid web worker settings: ${parsed.error.issues.map(({ path }) => path.join('.')).join(', ')}`,
    );
  }
  const {
    ODDS_DATABASE_URL: connectionString,
    ODDS_WEB_PROVIDER: source,
    ODDS_WEB_ARCHIVE_DATE: archiveDate,
    ODDS_WEB_ODDS_HISTORY_AH_ZERO: handicapBackfill,
    ODDS_WEB_FOOTBALL_CHARTS_SAMPLE: sampleBackfill,
  } = parsed.data;
  if (source !== 'primatips' && !archiveDate) {
    throw new Error('Set ODDS_WEB_ARCHIVE_DATE for this provider');
  }
  const today = source === 'sgodds' ? singaporeCalendar.format(now) : day(now);
  if (archiveDate && archiveDate >= today)
    throw new Error('ODDS_WEB_ARCHIVE_DATE must be in the past');
  if (handicapBackfill === 'true' && (source !== 'primatips' || archiveDate)) {
    throw new Error('ODDS_WEB_ODDS_HISTORY_AH_ZERO requires the continuous PrimaTips worker');
  }
  if (sampleBackfill === 'true' && (source !== 'primatips' || archiveDate)) {
    throw new Error('ODDS_WEB_FOOTBALL_CHARTS_SAMPLE requires the continuous PrimaTips worker');
  }
  return {
    connectionString, source, archiveDate,
    handicapBackfill: handicapBackfill === 'true',
    sampleBackfill: sampleBackfill === 'true',
  };
}

export async function startWebWorker(env) {
  const { connectionString, source, archiveDate, handicapBackfill, sampleBackfill } = readWebConfig(env);
  const provider = providers[source]();
  const pool = new pg.Pool({ connectionString, max: 4, connectionTimeoutMillis: 10000 });
  const boss = new PgBoss({
    connectionString,
    schema: 'odds_collector_jobs',
    createSchema: false,
    max: 4,
  });
  const logError = (error) =>
    console.error(JSON.stringify({ event: 'web_worker_error', error: error.message }));
  pool.on('error', logError);
  boss.on('error', logError);
  try {
    await prepareWebSchema(pool);
    await boss.start();
    await registerWebJobs(boss, provider, createWebStore(pool), {
      archiveDate,
      footballCharts: sampleBackfill ? backfillFootballChartsSample : undefined,
      oddsHistory: handicapBackfill ? createOddsHistoryProvider() : undefined,
    });
  } catch (error) {
    await Promise.allSettled([boss.stop(), pool.end()]);
    throw error;
  }

  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    try {
      await boss.stop({ graceful: true, timeout: 30000 });
    } catch (error) {
      process.exitCode = 1;
      logError(error);
    } finally {
      await pool.end();
    }
  }

  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  console.log(JSON.stringify({ event: 'web_worker_started', provider: source, archiveDate, handicapBackfill, sampleBackfill }));
}
