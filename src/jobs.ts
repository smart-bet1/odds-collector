import type { DatabaseSync } from 'node:sqlite';
import type { Endpoint, readPages } from './api.ts';
import { collectDate } from './collect.ts';

const dayMs = 86_400_000;
const jobs = {
  line: { offsets: [0, 1], endpoints: ['fixtures', 'odds'] },
  results: { offsets: [-1, 0], endpoints: ['fixtures'] },
} satisfies Record<string, { offsets: number[]; endpoints: Endpoint[] }>;

type JobName = keyof typeof jobs;
type JobOptions = { key: string; clock?: () => Date; fetchPages?: typeof readPages };

export function jobDates(name: JobName, now: Date) {
  return jobs[name].offsets.map((offset) => new Date(now.getTime() + offset * dayMs).toISOString().slice(0, 10));
}

export async function runJob(db: DatabaseSync, name: JobName, { key, clock = () => new Date(), fetchPages }: JobOptions) {
  const started = clock();
  const startedAt = started.toISOString();
  db.prepare(`
    INSERT INTO job_state(name, last_started_at) VALUES (?, ?)
    ON CONFLICT(name) DO UPDATE SET last_started_at = excluded.last_started_at
  `).run(name, startedAt);
  try {
    const summaries = [];
    for (const date of jobDates(name, started)) {
      summaries.push(...await collectDate(db, date, jobs[name].endpoints, key, fetchPages));
    }
    const finishedAt = clock().toISOString();
    db.prepare(`
      UPDATE job_state SET last_succeeded_at = ?, last_error = NULL, last_summary = ?
      WHERE name = ? AND last_started_at = ?
    `).run(finishedAt, JSON.stringify(summaries), name, startedAt);
    return {
      event: name === 'line' ? 'line_updated' : 'results_updated',
      job: name, startedAt, finishedAt, summaries,
    };
  } catch (error) {
    db.prepare(`
      UPDATE job_state SET last_error = ? WHERE name = ? AND last_started_at = ?
    `).run((error instanceof Error ? error.message : String(error)), name, startedAt);
    throw error;
  }
}

export function checkHealth(db: DatabaseSync, now: Date, maxAgeMinutes: number) {
  const lastRun = db.prepare('SELECT last_succeeded_at, last_error FROM job_state WHERE name = ?');
  return Object.keys(jobs).map((job) => {
    const state = lastRun.get(job);
    const lastSucceededAt = state?.last_succeeded_at as string | null | undefined ?? null;
    const ageMinutes = lastSucceededAt ? (now.getTime() - Date.parse(lastSucceededAt)) / 60_000 : null;
    const stale = ageMinutes === null || ageMinutes > maxAgeMinutes;
    return {
      event: 'job_health', job, stale, lastSucceededAt, lastError: state?.last_error ?? null,
    };
  });
}
