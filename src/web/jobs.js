import { z } from 'zod';
import { ingestDay } from './ingest-day.js';
import { archiveDates, day, dayOffset } from './observation.js';

const dayPayload = z.object({ date: z.iso.date(), kind: z.enum(['archive', 'refresh']) });
const refreshQueue = 'odds-refresh-calendar';

export async function registerWebJobs(
  boss,
  provider,
  store,
  { archiveDate, now = () => new Date(), log = console.log } = {},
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
    const end = day(now());
    const recent = dayJobs([dayOffset(end, -1), end, dayOffset(end, 1)], 'refresh');
    const dates = archiveDates(end);
    const completed = new Set(await store.completedArchiveDays(provider.name, dates[0], end));
    const remaining = dates.filter((date) => !completed.has(date)).reverse();
    await boss.insert(ingestQueue, [...recent, ...dayJobs(remaining, 'archive')]);
    log(
      JSON.stringify({
        event: 'web_calendar_queued',
        provider: provider.name,
        remaining: remaining.length,
      }),
    );
  }

  await boss.work(ingestQueue, { groupConcurrency: 1 }, async ([job]) => {
    try {
      const { date, kind } = dayPayload.parse(job.data);
      if (archiveDate && (kind !== 'archive' || date !== archiveDate)) {
        throw new Error('Unexpected date or job kind in the archive queue');
      }
      const counts = await ingestDay(provider, store, date, kind, job.id, job.signal);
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
  });

  if (archiveDate) {
    if (!(await store.archiveDayComplete(provider.name, archiveDate))) {
      await boss.insert(ingestQueue, dayJobs([archiveDate], 'archive'));
    }
    return;
  }

  await boss.createQueue(refreshQueue, { policy: 'exclusive', retryLimit: 4 });
  await boss.work(refreshQueue, refresh);
  await boss.schedule(refreshQueue, '0 * * * *', {}, { missed: 'once', tz: 'UTC' });
  await refresh();
}
