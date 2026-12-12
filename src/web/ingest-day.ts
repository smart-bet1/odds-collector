import { dayOffset } from './observation.ts';
import type { createWebStore } from './store.ts';
import type { Capture, WebProvider } from './types.ts';

export function upcomingDates(today: string) {
  return Array.from({ length: 8 }, (_, offset) => dayOffset(today, offset));
}

export async function ingestDay(
  provider: WebProvider,
  store: Pick<ReturnType<typeof createWebStore>, 'archiveDayComplete' | 'save' | 'completeArchiveDay'>,
  date: string,
  kind: Capture['kind'],
  jobId: string,
  signal: AbortSignal,
  now = () => new Date(),
) {
  const counts = { fixtures: 0, prices: 0, missingPrices: 0, skipped: false };
  if (kind === 'archive' && (await store.archiveDayComplete(provider.name, date))) {
    return { ...counts, skipped: true };
  }
  const key = kind === 'archive' ? `archive:${date}` : `refresh:${jobId}`;
  const refresh = kind === 'refresh';
  for await (const fixture of provider.fixtures(date, signal, { refresh, now })) {
    signal.throwIfAborted();
    let observation = fixture;
    if (refresh) {
      if (!fixture.kickoffAt) continue;
      const timestamp = now();
      if (timestamp >= fixture.kickoffAt) {
        if (!fixture.score) continue;
        observation = { ...fixture, quotes: [] };
      } else if (fixture.score) {
        continue;
      }
    }
    counts.fixtures += 1;
    if (observation.quotes.length === 0 && !observation.score) counts.missingPrices += 1;
    counts.prices += await store.save(provider.name, observation, { kind, key });
  }
  signal.throwIfAborted();
  if (kind === 'archive') await store.completeArchiveDay(provider.name, date, counts.fixtures);
  return counts;
}
