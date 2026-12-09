import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { registerWebJobs } from '../src/web/jobs.js';
import { archiveDates } from '../src/web/observation.js';
import { ingestOddsHistoryHandicap } from '../src/web/odds-history.js';
import { createWebStore, prepareWebSchema } from '../src/web/store.js';

const connectionString = process.env.ODDS_TEST_DATABASE_URL;

async function waitFor(check, timeout = 12000) {
  const end = Date.now() + timeout;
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

test('the Odds History queue links complete zero-handicap pairs to unique finished fixtures', {
  skip: !connectionString,
  timeout: 35000,
}, async () => {
  const pool = new pg.Pool({ connectionString });
  const boss = new PgBoss({ connectionString, schema: 'odds_collector_jobs', createSchema: false });
  try {
    await prepareWebSchema(pool);
    await boss.start();
    const store = createWebStore(pool);
    const date = '2026-10-25';
    const base = {
      fixtureDate: date,
      competition: 'premier-league-england',
      kickoffAt: new Date(`${date}T15:00:00Z`),
      homeTeam: 'Brighton',
      awayTeam: 'Leeds Utd',
      score: { home: 2, away: 1 },
      quotes: [{ market: '1x2', line: '', selection: 'home', price: '2.20' }],
    };
    const primary = (externalId, changes = {}) => store.save('primatips', {
      ...base,
      externalId,
      sourceUrl: `https://primatips.com/match/${externalId}`,
      ...changes,
    }, { kind: 'archive', key: `archive:${date}` });

    await primary('ah0-real');
    await primary('ah0-collision-a', { homeTeam: 'Sunderland' });
    await primary('ah0-collision-b', { homeTeam: 'Sunderland' });
    await primary('ah0-corrected', { homeTeam: 'Arsenal' });
    await store.save('primatips', {
      ...base,
      externalId: 'ah0-corrected',
      sourceUrl: 'https://primatips.com/match/ah0-corrected',
      homeTeam: 'Arsenal',
      score: { home: 3, away: 1 },
    }, { kind: 'refresh', key: 'refresh:score-correction' });
    assert.deepEqual(await store.oddsHistoryDates('2026-10-19', '2026-11-15', '2026-11-08'), []);
    await store.completeArchiveDay('primatips', date, 4);

    const zero = [
      { market: 'asian_handicap', line: '0', selection: 'home', price: '1.89' },
      { market: 'asian_handicap', line: '0', selection: 'away', price: '2.03' },
    ];
    const supplement = (externalId, changes = {}) => ({
      ...base,
      externalId,
      sourceUrl: `https://oddshistory.io/match/${externalId}`,
      homeTeam: 'Brighton & Hove Albion',
      awayTeam: 'Leeds United',
      bookmaker: 'pinnacle',
      quotePhase: 'closing',
      quotes: [...zero, ...base.quotes],
      ...changes,
    });

    await pool.query(`
      INSERT INTO odds_collector.archive_day (provider, fixture_date, fixtures)
      SELECT 'test-primary', date, 0
      FROM generate_series('2021-11-15'::date, '2026-11-14'::date, INTERVAL '1 day') AS date
      ON CONFLICT DO NOTHING
    `);
    await registerWebJobs(boss, { name: 'test-primary', async *fixtures() {} }, store, {
      now: () => new Date('2026-11-15'),
      log: () => {},
      oddsHistory: {
        name: 'odds-history',
        async *fixtures(requestedDate) {
          assert.equal(requestedDate, date);
          yield supplement('wrong-score', { score: { home: 1, away: 1 } });
          yield supplement('wrong-time', { kickoffAt: new Date(`${date}T15:05:00Z`) });
          yield supplement('ambiguous', { homeTeam: 'Sunderland' });
          yield supplement('corrected', { homeTeam: 'Arsenal' });
          yield supplement('incomplete', { quotes: [zero[0]] });
          yield supplement('quarter-goal', { quotes: zero.map((quote) => ({ ...quote, line: '0.25' })) });
          yield supplement('real');
          yield supplement('real');
        },
      },
    });

    await waitFor(() => store.archiveDayComplete('odds-history-ah-zero', date));
    assert.deepEqual(await store.oddsHistoryDates('2026-10-19', '2026-11-15', '2026-11-08'), []);
    const { rows } = await pool.query(`
      SELECT f.external_id, c.source_url, c.bookmaker, c.quote_phase, o.market, o.line, o.selection, o.price
      FROM odds_collector.fixture f JOIN odds_collector.fixture_capture c ON c.fixture_id = f.id
      JOIN odds_collector.odds o ON o.capture_id = c.id
      WHERE c.source_url LIKE 'https://oddshistory.io/%'
      ORDER BY o.selection
    `);
    assert.deepEqual(rows.map(({ selection, price }) => [selection, price]), [
      ['away', '2.0300'],
      ['home', '1.8900'],
    ]);
    for (const row of rows) {
      assert.equal(row.external_id, 'ah0-real');
      assert.equal(row.source_url, 'https://oddshistory.io/match/real');
      assert.equal(row.bookmaker, 'pinnacle');
      assert.equal(row.quote_phase, 'closing');
      assert.equal(row.market, 'asian_handicap');
      assert.equal(row.line, '0');
    }
    const original = await pool.query(`
      SELECT count(*)::int AS count
      FROM odds_collector.fixture_capture c JOIN odds_collector.odds o ON c.id = o.capture_id
      WHERE c.source_url = 'https://primatips.com/match/ah0-real' AND o.market = '1x2'
    `);
    assert.equal(original.rows[0].count, 1);
  } finally {
    await boss.stop();
    await pool.end();
  }
});

test('a completed PrimaTips import queues the handicap immediately and reconciliation picks up late prices', {
  skip: !connectionString,
  timeout: 45000,
}, async () => {
  const pool = new pg.Pool({ connectionString });
  const boss = new PgBoss({ connectionString, schema: 'odds_collector_sync_test_jobs', schedule: false });
  try {
    await prepareWebSchema(pool);
    await boss.start();
    const store = createWebStore(pool);
    const date = '2026-12-05';
    const fixture = {
      fixtureDate: date,
      competition: 'premier-league-england',
      kickoffAt: new Date(`${date}T15:00:00Z`),
      homeTeam: 'Arsenal',
      awayTeam: 'Everton',
      score: { home: 2, away: 1 },
    };
    const odds = [
      { market: 'asian_handicap', line: '0', selection: 'home', price: '1.89' },
      { market: 'asian_handicap', line: '0', selection: 'away', price: '2.03' },
    ];
    await pool.query(`
      INSERT INTO odds_collector.archive_day (provider, fixture_date, fixtures)
      SELECT 'primatips', date, 0
      FROM generate_series('2021-12-09'::date, '2026-12-08'::date, INTERVAL '1 day') AS date
      WHERE date <> $1::date
      ON CONFLICT DO NOTHING
    `, [date]);

    const provider = {
      name: 'primatips',
      async *fixtures(requestedDate) {
        if (requestedDate !== date) return;
        yield {
          ...fixture,
          externalId: 'late-handicap-prima',
          sourceUrl: 'https://primatips.com/match/late-handicap',
          quotes: [{ market: '1x2', line: '', selection: 'home', price: '2.20' }],
        };
      },
    };
    let pricesAvailable = false;
    const passes = [];
    await registerWebJobs(boss, provider, store, {
      now: () => new Date('2026-12-09'),
      log(message) {
        const event = JSON.parse(message);
        if (event.event === 'web_odds_history_ah_zero') passes.push(event);
      },
      oddsHistory: {
        name: 'odds-history',
        async *fixtures(requestedDate) {
          assert.equal(requestedDate, date);
          assert(await store.archiveDayComplete('primatips', date));
          yield {
            ...fixture,
            externalId: 'late-handicap-odds-history',
            sourceUrl: 'https://oddshistory.io/match/late-handicap',
            bookmaker: 'pinnacle',
            quotePhase: 'closing',
            quotes: pricesAvailable ? odds : [odds[0]],
          };
        },
      },
    });

    const queue = 'odds-history-ah-zero';
    async function completedPasses(count) {
      await waitFor(async () => {
        const jobs = await boss.findJobs(queue, { key: date });
        return jobs.filter(({ state }) => state === 'completed').length === count;
      }, 20000);
    }

    await completedPasses(1);
    assert.deepEqual(passes.map(({ date, prices }) => [date, prices]), [[date, 0]]);
    pricesAvailable = true;
    await boss.send('odds-history-ah-zero-calendar', {});
    await completedPasses(2);
    await boss.send('odds-history-ah-zero-calendar', {});
    await completedPasses(3);
    assert.deepEqual(passes.map(({ date, prices }) => [date, prices]), [[date, 0], [date, 2], [date, 0]]);
  } finally {
    await boss.stop();
    await pool.end();
  }
});

test('replays settled days for the verified kickoff discrepancies and links only the verified pairs', {
  skip: !connectionString,
  timeout: 35000,
}, async () => {
  const pool = new pg.Pool({ connectionString });
  const boss = new PgBoss({ connectionString, schema: 'odds_collector_reconciliation_test_jobs', schedule: false });
  try {
    await prepareWebSchema(pool);
    await boss.start();
    const store = createWebStore(pool);
    const cases = [
      {
        date: '2026-11-29', home: 'Everton', away: 'Liverpool', score: { home: 1, away: 1 },
        primaTipsId: '957590', primaTipsTime: '12:00', oddsHistoryTime: '12:05',
        oddsHistoryId: '2026-11-29-everton-vs-liverpool',
      },
      {
        date: '2026-12-05', home: 'Manchester Utd', away: 'Coventry City', score: { home: 3, away: 1 },
        primaTipsId: '958441', primaTipsTime: '15:00', oddsHistoryTime: '16:00',
        oddsHistoryId: '2026-12-05-manchester-united-vs-coventry-city',
      },
    ];
    const odds = [
      { market: 'asian_handicap', line: '0', selection: 'home', price: '1.89' },
      { market: 'asian_handicap', line: '0', selection: 'away', price: '2.03' },
    ];
    const published = new Map();
    for (const match of cases) {
      const fixture = {
        fixtureDate: match.date, competition: 'premier-league-england',
        homeTeam: match.home, awayTeam: match.away, score: match.score,
      };
      await store.save('primatips', {
        ...fixture, externalId: match.primaTipsId, quotes: [],
        sourceUrl: `https://primatips.com/tip/${match.primaTipsId}`,
        kickoffAt: new Date(`${match.date}T${match.primaTipsTime}:00Z`),
      }, { kind: 'archive', key: `archive:${match.date}` });
      await store.completeArchiveDay('odds-history-ah-zero', match.date, 0);
      published.set(match.date, {
        ...fixture, externalId: match.oddsHistoryId, quotes: odds,
        homeTeam: match.home === 'Manchester Utd' ? 'Manchester United' : match.home,
        sourceUrl: `https://oddshistory.io/match/${match.oddsHistoryId}`,
        kickoffAt: new Date(`${match.date}T${match.oddsHistoryTime}:00Z`),
        bookmaker: 'pinnacle', quotePhase: 'closing',
      });
    }

    await pool.query(`
      INSERT INTO odds_collector.archive_day (provider, fixture_date, fixtures)
      SELECT 'primatips', date, 0
      FROM generate_series('2021-12-20'::date, '2026-12-19'::date, INTERVAL '1 day') AS date
      ON CONFLICT DO NOTHING
    `);
    const everton = published.get('2026-11-29');
    const badMatches = {
      async *fixtures() {
        yield { ...everton, externalId: 'unverified-everton-vs-liverpool' };
        yield { ...everton, kickoffAt: new Date('2026-11-29T12:06:00Z') };
        yield { ...everton, score: { home: 2, away: 1 } };
        yield { ...everton, awayTeam: 'Arsenal' };
      },
    };
    const rejected = await ingestOddsHistoryHandicap(badMatches, store, everton.fixtureDate, AbortSignal.timeout(10000));
    assert.deepEqual(rejected, { completePairs: 4, unmatched: 4, fixtures: 0, prices: 0 });

    const oddsHistory = {
      name: 'odds-history',
      async *fixtures(date) {
        assert(published.has(date));
        yield published.get(date);
      },
    };
    const queue = 'odds-history-ah-zero';
    await registerWebJobs(boss, { name: 'primatips', async *fixtures() {} }, store, {
      now: () => new Date('2026-12-20'), log: () => {}, oddsHistory,
    });
    await waitFor(async () => {
      const jobs = await boss.findJobs(queue);
      return jobs.filter(({ state }) => state === 'completed').length === 2;
    });

    const { rows } = await pool.query(`
      SELECT f.external_id, c.kickoff_at, array_agg(o.selection ORDER BY o.selection) AS selections
      FROM odds_collector.fixture_capture c
      JOIN odds_collector.fixture f ON f.id = c.fixture_id
      JOIN odds_collector.odds o ON o.capture_id = c.id
      WHERE f.external_id = ANY ($1::text[]) AND o.market = 'asian_handicap' AND o.line = '0'
      GROUP BY f.external_id, c.kickoff_at ORDER BY f.external_id
    `, [cases.map(({ primaTipsId }) => primaTipsId)]);
    assert.deepEqual(rows.map(({ external_id, kickoff_at, selections }) =>
      [external_id, kickoff_at.toISOString(), selections]), cases.map((match) =>
      [match.primaTipsId, published.get(match.date).kickoffAt.toISOString(), ['away', 'home']]));

    for (const { date } of cases) {
      const retry = await ingestOddsHistoryHandicap(oddsHistory, store, date, AbortSignal.timeout(10000));
      assert.deepEqual(retry, { completePairs: 1, unmatched: 0, fixtures: 0, prices: 0 });
    }
    const calendarQueue = 'odds-history-ah-zero-calendar';
    const refresh = await boss.send(calendarQueue, {});
    await waitFor(async () => {
      const [job] = await boss.findJobs(calendarQueue, { id: refresh });
      return job?.state === 'completed';
    });
    assert.equal((await boss.findJobs(queue)).length, 2);
  } finally {
    await boss.stop();
    await pool.end();
  }
});
