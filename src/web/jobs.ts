import type { PgBoss, WorkHandler } from 'pg-boss';
import { z } from 'zod';
import { ingestUpcomingHandicap } from './asian-odds-portal.ts';
import { ingestDay, upcomingDates } from './ingest-day.ts';
import { ingestOddsHistoryHandicap } from './odds-history.ts';
import { archiveDates, day, dayOffset } from './observation.ts';
import type { createAsianOddsPortalProvider } from './asian-odds-portal.ts';
import type { createWebStore } from './store.ts';
import type { Capture, WebProvider } from './types.ts';

const dayPayload = z.object({ date: z.iso.date(), kind: z.enum(['archive', 'refresh']) });
const refreshQueue = 'odds-refresh-calendar';
const upcomingHandicapQueue = 'odds-upcoming-handicap';
const handicapQueue = 'odds-history-ah-zero';
const oddsHistoryStart = '2026-10-19';

type WebJobOptions = {
  archiveDate?: string | undefined;
  oddsHistory?: WebProvider | undefined;
  upcomingHandicap?: ReturnType<typeof createAsianOddsPortalProvider> | undefined;
  now?: () => Date;
  log?: (message: string) => void;
};

export async function registerWebJobs(
  boss: Pick<PgBoss, 'createQueue' | 'insert' | 'work' | 'schedule'>,
  provider: WebProvider,
  store: ReturnType<typeof createWebStore>,
  { archiveDate, oddsHistory, upcomingHandicap, now = () => new Date(), log = console.log }: WebJobOptions = {},
) {
  const ingestQueue = archiveDate
    ? `odds-ingest-pilot-${provider.name}-${archiveDate}`
    : 'odds-ingest-day';

  await boss.createQueue(ingestQueue, {
    policy: 'exclusive',
    retryLimit: 4,
    retryDelay: 60,
    retryBackoff: true,
    expireInSeconds: 900,
  });

  function dayJobs(dates: string[], kind: Capture['kind']) {
    return dates.map((date) => ({
      singletonKey: `${provider.name}:${kind}:${date}`,
      group: { id: provider.name },
      priority: kind === 'refresh' ? 10 : 0,
      data: { date, kind },
    }));
  }

  async function refresh() {
    const cycle = now();
    const end = day(cycle);
    const recent = dayJobs([dayOffset(end, -1), ...upcomingDates(end)], 'refresh');
    const dates = archiveDates(end);
    const completed = new Set(await store.completedArchiveDays(provider.name, dates[0] ?? end, end));
    const remaining = dates.filter((date) => !completed.has(date)).reverse();
    await boss.insert(ingestQueue, [...recent, ...dayJobs(remaining, 'archive')]);
    if (upcomingHandicap) {
      await boss.insert(upcomingHandicapQueue, [{
        singletonKey: cycle.toISOString().slice(0, 13),
        // Give the primary calendar time to save its fixture IDs.
        startAfter: new Date(cycle.getTime() + 5 * 60_000),
      }]);
    }
    log(
      JSON.stringify({
        event: 'web_calendar_queued',
        provider: provider.name,
        remaining: remaining.length,
      }),
    );
  }

  async function queueHandicapDates(date?: string) {
    if (!oddsHistory) return;
    const today = day(now());
    const start = date ?? oddsHistoryStart;
    if (start < oddsHistoryStart || start >= today) return;
    const end = date ? dayOffset(date, 1) : today;
    const dates = await store.oddsHistoryDates(start, end, dayOffset(today, -7));
    if (!dates.length) return;
    await boss.insert(handicapQueue, dates.map((date) => ({
      singletonKey: date,
      group: { id: oddsHistory.name },
      data: { date },
    })));
  }

  const ingest: WorkHandler<unknown, void> = async ([job]) => {
    if (!job) return;
    try {
      const { date, kind } = dayPayload.parse(job.data);
      if (archiveDate && (kind !== 'archive' || date !== archiveDate)) {
        throw new Error('Unexpected date or job kind in the archive queue');
      }
      const counts = await ingestDay(provider, store, date, kind, job.id, job.signal, now);
      log(
        JSON.stringify({
          event: 'web_odds_saved',
          provider: provider.name,
          date,
          kind,
          jobId: job.id,
          ...counts,
        }),
      );
      if (kind === 'archive' && oddsHistory && !archiveDate) await queueHandicapDates(date);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'web_job_failed',
          jobId: job.id,
          provider: provider.name,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      throw error;
    }
  };

  if (oddsHistory && !archiveDate) {
    const calendarQueue = 'odds-history-ah-zero-calendar';
    await boss.createQueue(handicapQueue, {
      policy: 'exclusive',
      retryLimit: 4,
      retryDelay: 60,
      retryBackoff: true,
      expireInSeconds: 900,
    });
    await boss.work(handicapQueue, { groupConcurrency: 1 }, async ([job]) => {
      if (!job) return;
      const { date } = z.object({ date: z.iso.date() }).parse(job.data);
      const settled = date < dayOffset(day(now()), -7);
      if (settled && (await store.archiveDayComplete(handicapQueue, date))) return;
      const counts = await ingestOddsHistoryHandicap(oddsHistory, store, date, job.signal);
      if (settled) {
        await store.completeArchiveDay(handicapQueue, date, counts.completePairs - counts.unmatched);
      }
      log(JSON.stringify({ event: 'web_odds_history_ah_zero', jobId: job.id, date, ...counts }));
    });
    await boss.createQueue(calendarQueue, { policy: 'exclusive', retryLimit: 4 });
    await boss.work(calendarQueue, () => queueHandicapDates());
    await boss.schedule(calendarQueue, '5 3 * * *', {}, { missed: 'once', tz: 'UTC' });
    await queueHandicapDates();
  }

  await boss.work(ingestQueue, { groupConcurrency: 1 }, ingest);

  if (archiveDate) {
    if (!(await store.archiveDayComplete(provider.name, archiveDate))) {
      await boss.insert(ingestQueue, dayJobs([archiveDate], 'archive'));
    }
    return;
  }

  if (upcomingHandicap) {
    await boss.createQueue(upcomingHandicapQueue, {
      policy: 'exclusive',
      retryLimit: 4,
      retryDelay: 60,
      retryBackoff: true,
      expireInSeconds: 120,
    });
    await boss.work(upcomingHandicapQueue, async ([job]) => {
      if (!job) return;
      const counts = await ingestUpcomingHandicap(upcomingHandicap, store, job.id, job.signal, now);
      log(JSON.stringify({ event: 'web_upcoming_handicap', jobId: job.id, ...counts }));
    });
  }

  await boss.createQueue(refreshQueue, { policy: 'exclusive', retryLimit: 4 });
  await boss.work(refreshQueue, refresh);
  await boss.schedule(refreshQueue, '0 * * * *', {}, { missed: 'once', tz: 'UTC' });
  await refresh();
}
