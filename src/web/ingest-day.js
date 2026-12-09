export async function ingestDay(provider, store, date, kind, jobId, signal) {
  const counts = { fixtures: 0, prices: 0, missingPrices: 0, skipped: false };
  if (kind === 'archive' && (await store.archiveDayComplete(provider.name, date))) {
    return { ...counts, skipped: true };
  }
  const key = kind === 'archive' ? `archive:${date}` : `refresh:${jobId}`;
  for await (const fixture of provider.fixtures(date, signal)) {
    signal.throwIfAborted();
    counts.fixtures += 1;
    if (fixture.quotes.length === 0) counts.missingPrices += 1;
    counts.prices += await store.save(provider.name, fixture, { kind, key });
  }
  signal.throwIfAborted();
  if (kind === 'archive') await store.completeArchiveDay(provider.name, date, counts.fixtures);
  return counts;
}
