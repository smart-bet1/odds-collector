import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { z } from 'zod';
import { createAsianOddsPortalProvider } from './asian-odds-portal.ts';
import { registerCanonicalWriter } from './canonical-writer.ts';
import { registerWebJobs } from './jobs.ts';
import { day } from './observation.ts';
import { createOddsHistoryProvider } from './odds-history.ts';
import { createPrimaTipsProvider } from './primatips.ts';
import { createSgoddsProvider } from './sgodds.ts';
import { createWebStore, prepareWebSchema } from './store.ts';

const config = z.object({
  ODDS_DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  ODDS_WEB_PROVIDER: z.enum(['primatips', 'odds-history', 'sgodds']).default('primatips'),
  ODDS_WEB_ARCHIVE_DATE: z.iso.date().optional(),
  ODDS_WEB_ASIAN_ODDS_PORTAL: z.enum(['true', 'false']).default('false'),
  ODDS_WEB_ODDS_HISTORY_AH_ZERO: z.enum(['true', 'false']).default('false'),
  ODDS_WEB_CANONICAL_WRITER: z.enum(['true', 'false']).default('false'),
  ODDS_WEB_CANONICAL_ASIAN_ODDS_PORTAL_ZERO: z.enum(['true', 'false']).default('false'),
  ODDS_WEB_CANONICAL_LOCAL_HANDICAP_ZERO: z.enum(['true', 'false']).default('false'),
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

export function readWebConfig(env: NodeJS.ProcessEnv, now = new Date()) {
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
    ODDS_WEB_ASIAN_ODDS_PORTAL: upcomingHandicap,
    ODDS_WEB_ODDS_HISTORY_AH_ZERO: handicapBackfill,
    ODDS_WEB_CANONICAL_WRITER: canonicalWriter,
    ODDS_WEB_CANONICAL_ASIAN_ODDS_PORTAL_ZERO: asianHandicapZero,
    ODDS_WEB_CANONICAL_LOCAL_HANDICAP_ZERO: localHandicapZero,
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
  if (upcomingHandicap === 'true' && (source !== 'primatips' || archiveDate)) {
    throw new Error('ODDS_WEB_ASIAN_ODDS_PORTAL requires the continuous PrimaTips worker');
  }
  if (canonicalWriter === 'true' && (source !== 'primatips' || archiveDate)) {
    throw new Error('ODDS_WEB_CANONICAL_WRITER requires the continuous PrimaTips worker');
  }
  if (asianHandicapZero === 'true' && canonicalWriter !== 'true') {
    throw new Error('ODDS_WEB_CANONICAL_ASIAN_ODDS_PORTAL_ZERO requires ODDS_WEB_CANONICAL_WRITER');
  }
  if (localHandicapZero === 'true' && canonicalWriter !== 'true') {
    throw new Error('ODDS_WEB_CANONICAL_LOCAL_HANDICAP_ZERO requires ODDS_WEB_CANONICAL_WRITER');
  }
  return {
    connectionString, source, archiveDate,
    handicapBackfill: handicapBackfill === 'true',
    upcomingHandicap: upcomingHandicap === 'true',
    canonicalWriter: canonicalWriter === 'true',
    asianHandicapZero: asianHandicapZero === 'true',
    localHandicapZero: localHandicapZero === 'true',
  };
}

export async function startWebWorker(env: NodeJS.ProcessEnv) {
  const { connectionString, source, archiveDate, handicapBackfill, upcomingHandicap,
    canonicalWriter, asianHandicapZero, localHandicapZero } = readWebConfig(env);
  const provider = providers[source]();
  const pool = new pg.Pool({ connectionString, max: 4, connectionTimeoutMillis: 10000 });
  const boss = new PgBoss({
    connectionString,
    schema: 'odds_collector_jobs',
    createSchema: false,
    max: 4,
  });
  const logError = (error: unknown) =>
    console.error(JSON.stringify({ event: 'web_worker_error', error: error instanceof Error ? error.message : String(error) }));
  pool.on('error', logError);
  boss.on('error', logError);
  try {
    await prepareWebSchema(pool);
    await boss.start();
    if (canonicalWriter) await registerCanonicalWriter(boss, pool, { asianHandicapZero, localHandicapZero });
    await registerWebJobs(boss, provider, createWebStore(pool), {
      archiveDate,
      upcomingHandicap: upcomingHandicap ? createAsianOddsPortalProvider() : undefined,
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
  console.log(JSON.stringify({ event: 'web_worker_started', provider: source, archiveDate, handicapBackfill, upcomingHandicap }));
}
