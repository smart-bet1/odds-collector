import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { registerWebJobs } from '../src/web/jobs.js';
import { archiveDates, day } from '../src/web/observation.js';
import { createWebStore, prepareWebSchema } from '../src/web/store.js';
import { upcomingDates, ingestDay } from '../src/web/ingest-day.js';
import { ingestUpcomingHandicap, readUpcomingHandicap } from '../src/web/asian-odds-portal.js';

const kickoff = new Date('2026-12-11T17:30:00Z');
const now = new Date('2026-12-10T12:00:00Z');
const origin = 'https://asianoddsportal.com/?day=week';
const record = {
  id: 'mt_155194700',
  competition_id: 'comp_0406',
  competition: '2. Bundesliga',
  country: 'Germany',
  kickoff_utc: '2026-12-11T17:30:00+00:00',
  home_team: '1. FC Magdeburg',
  away_team: '1. FC Nürnberg',
  ah_line: -0.5,
  ah_home: 1.975,
  ah_away: 2,
  odds_updated_at: '2026-12-10T11:00:00+00:00',
  ah_book: 'Bet365',
};
const page = (...rows) => '<script>upcoming:$R[1]=[' + rows.map((row, i) =>
  '$R[' + (i + 2) + ']=' + JSON.stringify(row).replace(/"([a-z_]+)":/g, '$1:'),
).join(',') + '],forms:[]</script>';

test('schedules today and seven more UTC dates across month boundaries', () => {
  assert.deepEqual(upcomingDates('2026-12-29'), [
    '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01',
    '2027-01-02', '2027-01-03', '2027-01-04', '2027-01-05',
  ]);
});

test('keeps valid named prices and recognizes identity without a good offer', () => {
  const [offer] = readUpcomingHandicap(page(record), now);
  assert.deepEqual(offer.quotes, [
    { market: 'asian_handicap', line: '-0.5', selection: 'home', price: '1.975' },
    { market: 'asian_handicap', line: '-0.5', selection: 'away', price: '2' },
  ]);
  assert.equal(offer.sourceUrl, origin + '#fixture-mt_155194700');
  assert.equal(offer.bookmaker, 'bet365');
  const [unpublished] = readUpcomingHandicap(page({ ...record, ah_away: null }), now);
  assert.deepEqual(unpublished.quotes, []);
  assert.equal(unpublished.rejected, false);
  assert.deepEqual(readUpcomingHandicap(page({ ...record, ah_line: -0.3 }), now)[0].quotes, []);
  const [badPrice] = readUpcomingHandicap(page({ ...record, ah_away: 1 }), now);
  assert.deepEqual(badPrice.quotes, []);
  assert.equal(badPrice.rejected, true);
  const [excessPrecision] = readUpcomingHandicap(
    page(record).replace('ah_home:1.975', 'ah_home:1.97500000000000001'), now,
  );
  assert.equal(excessPrecision.rejected, true);
  assert.deepEqual(
    readUpcomingHandicap(page({ ...record, odds_updated_at: kickoff.toISOString() }), now)[0].quotes,
    [],
  );
  assert.deepEqual(readUpcomingHandicap(page(record), kickoff), []);
  assert.throws(() => readUpcomingHandicap('<html>changed layout</html>', now), /upcoming/);
  assert.throws(() => readUpcomingHandicap(page(record, record), now), /duplicate/);
});

test('keeps canonical fixture identity and ignores ambiguous, shifted and reversed fixtures', async () => {
  const fixture = {
    fixtureId: 'original-uuid',
    competition: '2-bundesliga-germany',
    kickoffAt: kickoff,
    fixtureDate: '2026-12-11',
    homeTeam: 'Magdeburg',
    awayTeam: 'Nurnberg',
    hasCoreMarkets: true,
  };
  const writes = [];
  let candidates = [fixture];
  let offers = readUpcomingHandicap(page(record), now);
  const store = {
    upcomingPrimaTips: async () => candidates,
    saveUpcomingHandicap: async (...args) => { writes.push(args); return 2; },
  };
  const provider = { upcoming: async () => offers };
  const run = () => ingestUpcomingHandicap(provider, store, 'job', AbortSignal.timeout(1000), () => now);
  assert.deepEqual(await run(), { offers: 1, rejected: 0, matched: 1, readyWritten: 1, prices: 2 });
  const [[saved, matched, capture]] = writes;
  assert.equal(saved.quotes.length, 2);
  assert.equal(matched, fixture);
  assert.deepEqual(capture, { kind: 'refresh', key: 'asian-odds-portal:refresh:job' });

  candidates = [fixture, { ...fixture, fixtureId: 'collision' }];
  assert.equal((await run()).matched, 0);
  candidates = [{ ...fixture, kickoffAt: new Date(kickoff.getTime() + 60_000) }];
  assert.equal((await run()).matched, 0);
  candidates = [{ ...fixture, homeTeam: fixture.awayTeam, awayTeam: fixture.homeTeam }];
  assert.equal((await run()).matched, 0);
  candidates = [fixture];
  offers = [...offers, { ...offers[0], externalId: 'duplicate-event', quotes: [] }];
  assert.equal((await run()).matched, 0);
  assert.equal(writes.length, 1);
});

test('keeps refresh odds strictly before kickoff and leaves the archive independent', async () => {
  const saved = [];
  const fixture = { kickoffAt: kickoff, quotes: [{ price: '1.90' }], score: null };
  const provider = {
    name: 'primatips',
    async *fixtures() {
      yield fixture;
      yield { ...fixture, kickoffAt: now };
      yield { ...fixture, kickoffAt: new Date(now.getTime() - 1), score: { home: 1, away: 0 } };
      yield { ...fixture, kickoffAt: null };
      yield { ...fixture, score: { home: 2, away: 1 } };
    },
  };
  const store = { save: async (_, fixture) => { saved.push(fixture); return 1; } };
  await ingestDay(provider, store, '2026-12-11', 'refresh', 'job', AbortSignal.timeout(1000), () => now);
  assert.deepEqual(saved, [
    fixture,
    { ...fixture, kickoffAt: new Date(now.getTime() - 1), score: { home: 1, away: 0 }, quotes: [] },
  ]);
});

const connectionString = process.env.ODDS_TEST_DATABASE_URL;

test('stores both sources on one fixture and rejects retries and obsolete kickoff times', {
  skip: !connectionString,
}, async () => {
  const pool = new pg.Pool({ connectionString });
  try {
    await prepareWebSchema(pool);
    const store = createWebStore(pool);
    const kickoffAt = new Date(Date.now() + 172_800_000);
    const fixtureDate = day(kickoffAt);
    const primary = {
      fixtureDate,
      kickoffAt,
      competition: '2-bundesliga-germany',
      externalId: 'sma-138-upcoming-contract',
      homeTeam: 'Magdeburg',
      awayTeam: 'Nurnberg',
      sourceUrl: 'https://primatips.com/tip/sma-138-upcoming-contract',
      quotes: [{ market: '1x2', line: '', selection: 'home', price: '1.89' }],
    };
    const [offer] = readUpcomingHandicap(page(record), now);
    const next = { kind: 'refresh', key: 'refresh:sma-138-primary' };
    assert.equal(await store.save('primatips', primary, next), 1);
    const [matched] = (await store.upcomingPrimaTips()).filter(
      (fixture) => fixture.homeTeam === primary.homeTeam && fixture.awayTeam === primary.awayTeam,
    );
    assert(matched);
    assert.equal(matched.hasCoreMarkets, false);
    const snapshot = { kind: 'refresh', key: 'asian-odds-portal:refresh:sma-138' };
    assert.equal(await store.saveUpcomingHandicap(offer, matched, snapshot), 2);
    assert.equal(await store.saveUpcomingHandicap(offer, matched, snapshot), 0);
    const moved = new Date(kickoffAt.getTime() + 900_000);
    assert.equal(await store.save('primatips', { ...primary, kickoffAt: moved }, {
      ...next, key: 'refresh:sma-138-primary-rescheduled',
    }), 1);
    assert.equal(await store.saveUpcomingHandicap(offer, matched, {
      ...snapshot, key: 'asian-odds-portal:refresh:sma-138-stale',
    }), 0);
    assert.equal(await store.save('primatips', { ...primary, kickoffAt: new Date(0) }, {
      ...next, key: 'refresh:sma-138-late',
    }), 0);
    const { rows } = await pool.query(`
      SELECT c.source_url, c.bookmaker, o.market, o.line, o.selection, o.price
      FROM odds_collector.fixture_capture c
      JOIN odds_collector.odds o ON o.capture_id = c.id
      WHERE c.fixture_id = $1 ORDER BY c.id, o.selection
    `, [matched.fixtureId]);
    assert.deepEqual(rows.map(({ market, line, selection, price, bookmaker }) => (
      [market, line, selection, price, bookmaker]
    )), [
      ['1x2', '', 'home', '1.8900', null],
      ['asian_handicap', '-0.5', 'away', '2.0000', 'bet365'],
      ['asian_handicap', '-0.5', 'home', '1.9750', 'bet365'],
      ['1x2', '', 'home', '1.8900', null],
    ]);
    assert.equal(rows[1].source_url, offer.sourceUrl);
  } finally {
    await pool.end();
  }
});

test('queues the supplement only when enabled and retains the hourly calendar', async () => {
  for (const enabled of [false, true]) {
    const inserted = new Map();
    const schedules = new Map();
    const boss = {
      createQueue: async () => {},
      work: async () => {},
      schedule: async (name, cron) => { schedules.set(name, cron); },
      unschedule: async (name) => { schedules.delete(name); },
      insert: async (name, jobs) => { inserted.set(name, jobs); },
    };
    const store = {
      completedArchiveDays: async (_, _start, end) => archiveDates(end),
    };
    await registerWebJobs(boss, { name: 'primatips' }, store, {
      now: () => now,
      upcomingHandicap: enabled ? {} : undefined,
      log: () => {},
    });
    const dates = inserted.get('odds-ingest-day').map(({ data }) => data.date);
    assert.deepEqual(dates, ['2026-12-09', ...upcomingDates('2026-12-10')]);
    assert.equal(schedules.get('odds-refresh-calendar'), '0 * * * *');
    assert.equal(inserted.has('odds-upcoming-handicap'), enabled);
    if (enabled) {
      const [job] = inserted.get('odds-upcoming-handicap');
      assert.equal(job.singletonKey, '2026-12-10T12');
      assert.equal(job.startAfter.toISOString(), '2026-12-10T12:05:00.000Z');
    }
  }
});
