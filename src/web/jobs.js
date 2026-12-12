import { z } from 'zod';
import { ingestUpcomingHandicap } from './asian-odds-portal.js';
import { collectFootyCheck } from './footycheck-ingest.js';
import { ingestDay, upcomingDates } from './ingest-day.js';
import { ingestOddsHistoryHandicap } from './odds-history.js';
import { archiveDates, day, dayOffset } from './observation.js';

const dayPayload = z.object({ date: z.iso.date(), kind: z.enum(['archive', 'refresh']) });
const refreshQueue = 'odds-refresh-calendar';
const upcomingHandicapQueue = 'odds-upcoming-handicap';
const handicapQueue = 'odds-history-ah-zero';
const footyCheckQueue = 'odds-footycheck';
const oddsHistoryStart = '2026-10-19';

export async function registerWebJobs(
  boss,
  provider,
  store,
  { archiveDate, oddsHistory, upcomingHandicap, footyCheck, now = () => new Date(), log = console.log } = {},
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

  function dayJobs(dates, kind) {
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
    const completed = new Set(await store.completedArchiveDays(provider.name, dates[0], end));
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

  async function queueHandicapDates(date) {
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

  async function ingest([job]) {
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
          error: error.message,
        }),
      );
      throw error;
    }
  }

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
      const date = z.iso.date().parse(job.data.date);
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

  if (!archiveDate) {
    await boss.createQueue(footyCheckQueue, {
      policy: 'exclusive', retryLimit: 4, retryDelay: 60, retryBackoff: true, expireInSeconds: 900,
    });
    if (footyCheck) {
      await boss.work(footyCheckQueue, async ([job]) => {
        const today = day(now());
        const counts = await collectFootyCheck(
          footyCheck, store, dayOffset(today, -2), upcomingDates(today).at(-1), { signal: job.signal },
        );
        log(JSON.stringify({ event: 'web_footycheck_odds', jobId: job.id, ...counts }));
      });
      await boss.schedule(footyCheckQueue, '15 * * * *', {}, { missed: 'once', tz: 'UTC' });
      await boss.send(footyCheckQueue, {});
    } else {
      await boss.unschedule(footyCheckQueue);
    }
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
      const counts = await ingestUpcomingHandicap(upcomingHandicap, store, job.id, job.signal, now);
      log(JSON.stringify({ event: 'web_upcoming_handicap', jobId: job.id, ...counts }));
    });
  }

  await boss.createQueue(refreshQueue, { policy: 'exclusive', retryLimit: 4 });
  await boss.work(refreshQueue, refresh);
  await boss.schedule(refreshQueue, '0 * * * *', {}, { missed: 'once', tz: 'UTC' });
  await refresh();
}
