import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { createWebStore, prepareWebSchema } from '../src/web/store.ts';
import { createAsianOddsArchive, readArchivePage, backfillAsianHandicap } from '../src/web/asian-odds-portal-archive.ts';

const row = {
  id: 'mt_511586372', competition_id: 'comp_0406', competition: '2. Bundesliga', country: 'Germany',
  kickoff_utc: '2026-12-06T12:30:00+00:00', home_team: 'Darmstadt 98', away_team: 'Eintracht Braunschweig',
  home_goals: 1, away_goals: 0, ah_line: -0.25, ah_home: 1.975, ah_away: 2, ah_book: null,
};
const league = '2-bundesliga';
const start = '2021-12-10';
const end = '2026-12-06';
const createPage = (rows, first = 1, total = rows.length) => (
  `<span>${first}–${first + rows.length - 1} of ${total} matches</span>` +
  rows.map((row) => JSON.stringify(row).replace(/"([a-z_]+)":/g, '$1:')).join('')
);
const origin = 'https://asianoddsportal.com/history/2-bundesliga';
const fixture = {
  fixtureId: 'original-uuid',
  kickoffAt: new Date(row.kickoff_utc), fixtureDate: '2026-12-06',
  competition: '2-bundesliga-germany', homeTeam: 'Darmstadt 98', awayTeam: 'E. Braunschweig',
  homeGoals: 1, awayGoals: 0, coreMarkets: ['1x2', 'totals', 'btts'],
};

test('reads closing pairs on the home line and preserves exact prices and unknown bookmaker', () => {
  const html = createPage([row]);
  const { total, fixtures: [archive] } = readArchivePage(html, league, 1);
  assert.equal(total, 1);
  assert.equal(archive.bookmaker, null);
  assert.equal(archive.sourceUrl, origin);
  assert.equal(archive.quotePhase, 'closing');
  assert.deepEqual(archive.quotes, [
    { market: 'asian_handicap', line: '-0.25', selection: 'home', price: '1.975' },
    { market: 'asian_handicap', line: '-0.25', selection: 'away', price: '2' },
  ]);
  const [unpublished] = readArchivePage(createPage([{ ...row, ah_away: null }]), league, 1).fixtures;
  assert.deepEqual(unpublished.quotes, []);
  assert.equal(unpublished.malformedOffer, false);
  const [malformed] = readArchivePage(html.replace('1.975', '1.97500000000001'), league, 1).fixtures;
  assert.deepEqual(malformed.quotes, []);
  assert.equal(malformed.malformedOffer, true);
  assert.throws(() => readArchivePage(html, league, 2), /pagination/);
  assert.throws(() => readArchivePage(html.replace('of 1', 'of 2'), league, 1), /pagination/);
});

test('rejects duplicate pages and country mismatches instead of applying an incomplete scan', async () => {
  const rows = Array.from({ length: 50 }, (_, index) => ({
    ...row, id: `mt_${index}`, competition: 'Premier League', country: 'England',
  }));
  const requests = [];
  const archive = createAsianOddsArchive(async (url) => {
    requests.push(url);
    const second = url.endsWith('?page=2');
    return new Response(createPage(second ? [rows[0]] : rows, second ? 51 : 1, 51));
  });
  await assert.rejects(archive.fixtures(AbortSignal.timeout(8000)), /duplicate/);
  assert.equal(requests.length, 2);
  assert.throws(() => readArchivePage(createPage([{ ...row, country: 'England' }]), league, 1), /competition/);
});

test('selects only complete fixtures and never calls the writer in dry-run', async () => {
  const [offer] = readArchivePage(createPage([row]), league, 1).fixtures;
  const other = { ...fixture, fixtureId: 'incomplete', homeTeam: 'Other' };
  const writes = [];
  const provider = { fixtures: async () => [offer] };
  const store = {
    primaryArchive: async () => [fixture, other],
    saveAsianHandicapArchive: async (...args) => { writes.push(args); return { matched: true, prices: 2 }; },
  };
  const options = { start, end, signal: AbortSignal.timeout(1000) };
  const preview = await backfillAsianHandicap(provider, store, options);
  assert.deepEqual(preview.fixtureIds, [fixture.fixtureId]);
  assert.equal(preview.incompleteFixtures, 1);
  assert.equal(writes.length, 0);

  const applied = await backfillAsianHandicap(provider, store, { ...options, apply: true });
  assert.equal(applied.pricesWritten, 2);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].fixtureId, fixture.fixtureId);

  const zeroOffer = { ...offer, quotes: offer.quotes.map((quote) => ({ ...quote, line: '0' })) };
  const zeroStore = { ...store, primaryArchive: async () => [{ ...fixture, coreMarkets: [] }] };
  const zeroPreview = await backfillAsianHandicap({ fixtures: async () => [zeroOffer] }, zeroStore,
    { ...options, zeroOnly: true });
  assert.deepEqual(zeroPreview.fixtureIds, [fixture.fixtureId]);
  const nonzeroPreview = await backfillAsianHandicap({
    fixtures: async () => [{ ...offer, quotes: offer.quotes.map((quote) => ({ ...quote, line: '-0.5' })) }],
  }, store, { ...options, zeroOnly: true });
  assert.deepEqual(nonzeroPreview.fixtureIds, []);
  assert.equal(writes.length, 1);

  for (const [prima, offers] of [
    [[fixture, { ...fixture, fixtureId: 'duplicate' }], [offer]],
    [[fixture], [offer, { ...offer, externalId: 'mt_12', quotes: [] }]],
    [[{ ...fixture, homeGoals: 2 }], [offer]],
    [[{ ...fixture, coreMarkets: ['1x2', 'btts'] }], [offer]],
    [[{ ...fixture, kickoffAt: new Date(fixture.kickoffAt.getTime() + 60_000) }], [offer]],
  ]) {
    const report = await backfillAsianHandicap({ fixtures: async () => offers }, {
      primaryArchive: async () => prima,
    }, options);
    assert.deepEqual(report.fixtureIds, []);
  }
});

const connectionString = process.env.ODDS_TEST_DATABASE_URL;

test('keeps archive writes append-only and idempotent on the stored fixture', {
  skip: !connectionString,
}, async () => {
  const pool = new pg.Pool({ connectionString });
  try {
    await prepareWebSchema(pool);
    const store = createWebStore(pool);
    const primary = {
      ...fixture, externalId: 'sma-142-primary', sourceUrl: 'https://primatips.com/tip/sma-142-primary',
      score: { home: fixture.homeGoals, away: fixture.awayGoals },
      quotes: [
        { market: '1x2', line: '', selection: 'home', price: '1.89' },
        { market: '1x2', line: '', selection: 'draw', price: '3.2' },
        { market: '1x2', line: '', selection: 'away', price: '4.2' },
        { market: 'totals', line: '2.5', selection: 'over', price: '1.84' },
        { market: 'totals', line: '2.5', selection: 'under', price: '2' },
        { market: 'btts', line: '', selection: 'yes', price: '1.65' },
        { market: 'btts', line: '', selection: 'no', price: '2.1' },
      ],
    };
    const archive = { kind: 'archive', key: 'archive:2026-12-06' };
    assert.equal(await store.save('primatips', primary, archive), 7);
    const lateOnly = {
      ...primary, externalId: 'sma-142-late', homeTeam: 'Other home',
    };
    await store.save('primatips', { ...lateOnly, quotes: lateOnly.quotes.slice(0, 5) }, archive);
    // Legacy refresh captures may predate the collector's pre-kickoff write guard.
    const { rows: [legacy] } = await pool.query(`
      INSERT INTO odds_collector.fixture_capture (
        fixture_id, source_url, competition, fixture_date, kickoff_at, home_team, away_team,
        home_goals, away_goals, capture_kind, capture_key
      )
      SELECT c.fixture_id, c.source_url, c.competition, c.fixture_date, c.kickoff_at,
             c.home_team, c.away_team, c.home_goals, c.away_goals,
             'refresh', 'refresh:sma-142-after-kickoff'
      FROM odds_collector.fixture_capture c JOIN odds_collector.fixture f ON f.id = c.fixture_id
      WHERE f.provider = 'primatips' AND f.external_id = $1 AND c.capture_key = $2
      RETURNING id
    `, [lateOnly.externalId, archive.key]);
    await pool.query(`
      INSERT INTO odds_collector.odds (capture_id, market, line, selection, price)
      VALUES ($1, 'btts', '', 'yes', '1.65'), ($1, 'btts', '', 'no', '2.10')
    `, [legacy.id]);
    const [late] = (await store.primaryArchive(start, end)).filter(({ homeTeam }) => homeTeam === 'Other home');
    assert.deepEqual(late.coreMarkets.sort(), ['1x2', 'totals']);
    const [target] = (await store.primaryArchive(start, end)).filter(({ homeTeam, awayTeam }) =>
      homeTeam === primary.homeTeam && awayTeam === primary.awayTeam,
    );
    assert(target);
    assert.deepEqual(target.coreMarkets.sort(), ['1x2', 'btts', 'totals']);

    const [offer] = readArchivePage(createPage([row]), league, 1).fixtures;
    const provider = { fixtures: async () => [
      offer,
      { ...offer, externalId: 'mt_12', homeTeam: 'Other home' },
    ] };
    const options = { start, end, signal: AbortSignal.timeout(10000) };
    const preview = await backfillAsianHandicap(provider, store, options);
    assert.deepEqual(preview.fixtureIds, [target.fixtureId]);
    const verify = async () => (await pool.query(`
      SELECT c.source_url, c.quote_phase, c.bookmaker, o.market, o.line, o.selection, o.price
      FROM odds_collector.fixture_capture c JOIN odds_collector.odds o ON o.capture_id = c.id
      WHERE c.fixture_id = $1 ORDER BY c.id, o.market, o.selection
    `, [target.fixtureId])).rows;
    const original = await verify();
    assert.equal(original.length, 7);

    const written = await backfillAsianHandicap(provider, store, { ...options, apply: true });
    assert.equal(written.pricesWritten, 2);
    const repeated = await backfillAsianHandicap(provider, store, { ...options, apply: true });
    assert.equal(repeated.pricesWritten, 0);
    assert(repeated.fixtureIds.includes(target.fixtureId));
    const prices = await verify();
    assert.deepEqual(prices.slice(0, 7), original);
    assert.deepEqual(prices.slice(7).map(({ source_url, quote_phase, bookmaker, market, line, selection, price }) => (
      [source_url, quote_phase, bookmaker, market, line, selection, price]
    )), [
      [origin, 'closing', null, 'asian_handicap', '-0.25', 'away', '2.0000'],
      [origin, 'closing', null, 'asian_handicap', '-0.25', 'home', '1.9750'],
    ]);

    const updatedOffer = { ...offer, quotes: offer.quotes.map((quote) => ({ ...quote, line: '0' })) };
    const zero = { fixtures: async () => [updatedOffer] };
    const zeroOptions = { ...options, apply: true, zeroOnly: true };
    const writes = await Promise.all([
      backfillAsianHandicap(zero, store, zeroOptions),
      backfillAsianHandicap(zero, store, zeroOptions),
    ]);
    assert.equal(writes.reduce((total, result) => total + result.pricesWritten, 0), 2);
    const withZero = await verify();
    assert.deepEqual(withZero.slice(0, prices.length), prices);
    assert.deepEqual(withZero.slice(prices.length).map(({ line }) => line), ['0', '0']);

    await store.save('primatips', { ...primary, score: { home: 2, away: 0 }, quotes: [] }, {
      kind: 'refresh', key: 'refresh:sma-142-corrected-score',
    });
    assert.deepEqual(await store.saveAsianHandicapArchive(offer, target), { matched: false, prices: 0 });
    assert.deepEqual(await verify(), withZero);
  } finally {
    await pool.end();
  }
});
