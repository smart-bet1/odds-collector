import type { DatabaseSync } from 'node:sqlite';
import { type Endpoint, readPages } from './api.ts';
import { savePage } from './store.ts';

export async function collectDate(db: DatabaseSync, date: string, endpoints: readonly Endpoint[], key: string, fetchPages: typeof readPages = readPages) {
  const summaries = [];
  for (const endpoint of endpoints) {
    const summary = { date, endpoint, pages: 0, saved: 0, skipped: 0 };
    for await (const page of fetchPages(endpoint, date, key)) {
      const { count, skipped } = savePage(db, endpoint, date, page);
      summary.pages += 1;
      summary.saved += count;
      summary.skipped += skipped;
    }
    summaries.push(summary);
  }
  return summaries;
}
