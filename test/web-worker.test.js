import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { registerWebJobs } from '../src/web/jobs.js';
import { archiveDates } from '../src/web/observation.js';
import { createWebStore, prepareWebSchema } from '../src/web/store.js';

const connectionString = process.env.ODDS_TEST_DATABASE_URL;

async function waitFor(check) {
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    const found = await check();
    if (found) return found;
    await delay(50);
  }
  assert.fail('Timed out waiting for the web worker');
}

test('retries an archive day in pg-boss and keeps the original PostgreSQL snapshot', {
  skip: !connectionString,
  timeout: 35000,
}, async () => {
  const pool = new pg.Pool({ connectionString });
  const boss = new PgBoss({ connectionString, schema: 'odds_collector_jobs', createSchema: false });
  try {
    await Promise.all([prepareWebSchema(pool), prepareWebSchema(pool)]);
    await boss.start();
    const store = createWebStore(pool);
    const pending = '2021-12-11';
    const end = '2026-12-09';
    const provider = {
      name: `test-${randomUUID()}`,
      async *fixtures(date) {
        const archive = date === pending;
        if (archive) attempts += 1;
        yield {
          fixtureDate: date,
          externalId: date,
          sourceUrl: `https://example.test/match/${date}`,
          competition: 'test',
          kickoffAt: new Date(`${date}T12:00:00Z`),
          homeTeam: 'Home',
          awayTeam: 'Away',
          score: { home: 2, away: 1 },
          bookmaker: 'test-book',
          quotePhase: 'closing',
          quotes: [
            { market: 'btts', line: '', selection: attempts <= 1 ? 'yes' : 'no', price: '1.80' },
          ],
        };
        if (archive && attempts === 1)
          throw new Error('test provider failed halfway through the day');
      },
    };
    let attempts = 0;
    for (const date of archiveDates(end)) {
      if (date !== pending) await store.completeArchiveDay(provider.name, date, 0);
    }
    await registerWebJobs(boss, provider, store, {
      now: () => new Date(end),
      log: () => {},
    });

    assert.equal((await boss.getSchedule('odds-refresh-calendar')).cron, '0 * * * *');
    const retry = await waitFor(async () => {
      const jobs = await boss.findJobs('odds-ingest-day', {
        key: `${provider.name}:archive:${pending}`,
      });
      return jobs.find(({ state }) => state === 'retry');
    });
    await boss.update('odds-ingest-day', undefined, {
      id: retry.id,
      startAfter: new Date().toISOString(),
    });
    await waitFor(() => store.archiveDayComplete(provider.name, pending));
    assert.equal(attempts, 2);
    const { rows } = await pool.query(
      `
      SELECT c.bookmaker, c.quote_phase, c.kickoff_at, c.received_at, o.selection, o.price
      FROM odds_collector.fixture AS f JOIN odds_collector.fixture_capture AS c ON c.fixture_id = f.id
      JOIN odds_collector.odds AS o ON o.capture_id = c.id
      WHERE f.provider = $1 AND c.capture_kind = 'archive'
    `,
      [provider.name],
    );
    assert.equal(rows.length, 1);
    const [saved] = rows;
    assert.equal(saved.selection, 'yes');
    assert.equal(saved.price, '1.8000');
    assert.equal(saved.bookmaker, 'test-book');
    assert.equal(saved.quote_phase, 'closing');
    assert.equal(saved.kickoff_at.toISOString(), `${pending}T12:00:00.000Z`);
    assert(saved.received_at > saved.kickoff_at);

    const counts = await pool.query(
      `
      SELECT count(*)::int AS count
      FROM odds_collector.fixture AS f JOIN odds_collector.fixture_capture AS c ON c.fixture_id = f.id
      WHERE f.provider = $1 AND c.capture_kind = 'refresh'
    `,
      [provider.name],
    );
    assert.equal(counts.rows[0].count, 3);
  } finally {
    await boss.stop();
    await pool.end();
  }
});
