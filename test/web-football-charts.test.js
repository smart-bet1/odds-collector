import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { backfillFootballCharts, requiredMarkets } from '../src/web/football-charts.js';
import { createWebStore, prepareWebSchema } from '../src/web/store.js';

const connectionString = process.env.ODDS_TEST_DATABASE_URL;

test('Football Charts backfills complete markets and reports the missing ones', {
  skip: !connectionString,
}, async () => {
  const pool = new pg.Pool({ connectionString });
  const dir = await mkdtemp(join(tmpdir(), 'odds-charts-test-'));
  const signal = new AbortController().signal;
  const source = 'https://example.test/odds.zip';
  const date = '2025-01-19';
  const kickoffAt = new Date(`${date}T12:30:00Z`);
  const store = createWebStore(pool);
  const fixture = {
    fixtureDate: date, kickoffAt, competition: '2-bundesliga-germany',
    homeTeam: 'Karlsruher', awayTeam: 'Fortuna Düsseldorf', score: { home: 2, away: 2 },
    sourceUrl: 'https://example.test/primatips',
  };
  const bttsYes = { market: 'btts', line: '', selection: 'yes', price: '1.8' };
  const baseMarkets = [
    { market: '1x2', line: '', selection: 'home', price: '2.1' },
    { market: '1x2', line: '', selection: 'draw', price: '3.2' },
    { market: '1x2', line: '', selection: 'away', price: '3.3' },
    { market: 'totals', line: '2.5', selection: 'over', price: '1.8' },
    { market: 'totals', line: '2.5', selection: 'under', price: '2.0' },
  ];

  try {
    await prepareWebSchema(pool);
    async function save(externalId, changes, key = `archive:${date}`, kind = 'archive') {
      await store.save('primatips', {
        ...fixture, externalId, quotes: [], ...changes,
      }, { kind, key });
    }
    await save('charts-complete', { quotes: [...baseMarkets, bttsYes, { ...bttsYes, selection: 'no' }] });
    await save('charts-partial', { homeTeam: 'Hannover', awayTeam: 'Paderborn', quotes: [...baseMarkets, bttsYes] });
    await save('charts-partial', { homeTeam: 'Hannover', awayTeam: 'Paderborn',
      quotes: [{ ...bttsYes, selection: 'no' }] }, 'charts-test-btts-split');
    await save('charts-ambiguous-1', { homeTeam: 'Kaiserslautern' });
    await save('charts-ambiguous-2', { homeTeam: 'Kaiserslautern' });
    await save('charts-wrong-kickoff', { homeTeam: 'Hamburger', kickoffAt: new Date(`${date}T13:30:00Z`) });
    await save('charts-corrected', { homeTeam: 'FC Koln' });
    await save('charts-corrected', { homeTeam: 'FC Koln', score: { home: 4, away: 2 } }, 'refresh:charts-latest', 'refresh');
    await save('charts-market-fallback', { homeTeam: 'Magdeburg' });
    await save('charts-source-duplicate', { homeTeam: 'Ulm 1846' });
    await store.completeArchiveDay('primatips', date, 8);

    const close = `${date}T12:25:00Z`;
    const archive = join(dir, 'odds.zip');
    const matchHeader = 'op_id,league,match_date,kickoff_time,home_team,away_team,home_goals,away_goals';
    const match = (id, team, opponent = 'Dusseldorf') => `${id},germany2,${date},12:30,${team},${opponent},2,2`;
    const files = {
      'matches.csv': [
        matchHeader, match('chartA', 'Karlsruher SC'), match('chartB', 'Hannover', 'Paderborn'),
        match('chartC', 'Kaiserslautern'), match('chartD', 'Hamburger SV'), match('chartE', 'FC Koln'),
        match('chartF', 'Magdeburg'), match('chartG', 'Ulm'), match('chartH', 'Ulm 1846'),
      ],
      'odds_ah.csv': [
        'op_id,bookmaker_id,bookmaker,line,close_at,close_home,close_away',
        ...['chartA', 'chartB', 'chartC', 'chartD', 'chartE', 'chartF', 'chartG', 'chartH'].map((id) =>
          `${id},16,Bet365,0,${close},1.90,1.98`),
        `chartA,2,Other,0,${close},1.90,`,
        `chartA,2,Other,-0.25,${close},1.90,1.98`,
        `chartA,2,Other,0,${date}T13:00:00Z,1.90,1.98`,
      ],
      'odds_1x2.csv': ['op_id,scope,bookmaker_id,bookmaker,close_at,close_home,close_draw,close_away',
        `chartA,ht,16,Bet365,${close},1.9,3.0,2.4`, `chartF,ft,1,Other,${close},1.9,3.0,2.4`],
      'odds_ou.csv': ['op_id,scope,bookmaker_id,bookmaker,line,close_at,close_over,close_under',
        `chartA,ft,16,Bet365,3.5,${close},2.4,1.9`, `chartF,ft,16,Bet365,2.5,${close},2.4,1.9`],
      'odds_bts.csv': ['op_id,bookmaker_id,bookmaker,close_at,close_yes,close_no',
        `chartB,16,Bet365,${close},1.85,`, `chartF,3,Another,${close},1.85,1.98`],
    };
    await Promise.all(Object.entries(files).map(([name, lines]) =>
      writeFile(join(dir, name), lines.join('\n') + '\n')));
    execFileSync('zip', ['-q', archive, ...Object.keys(files)], { cwd: dir });

    const preview = await backfillFootballCharts(store, archive, source, signal);
    const apply = { apply: true };
    const first = await backfillFootballCharts(store, archive, source, signal, apply);
    const second = await backfillFootballCharts(store, archive, source, signal, apply);
    const { unmatchedFixtures, ...counts } = first;
    assert.deepEqual(unmatchedFixtures.map(({ externalId, reason }) => [externalId, reason]),
      [['chartC', 'ambiguous'], ['chartD', 'missing'], ['chartE', 'missing'],
        ['chartG', 'ambiguous'], ['chartH', 'ambiguous']]);
    assert.deepEqual({ ...counts, incomplete: first.incomplete.map(({ primaTipsId, missingMarkets }) =>
      ({ primaTipsId, missingMarkets })) }, {
      matched: 3, unmatched: 5, captures: 6, prices: 13, invalidRows: 1, complete: 2,
      handicapZero: 3, newHandicapZero: 3,
      incomplete: [
        { primaTipsId: 'charts-partial', missingMarkets: ['btts'] },
      ],
    });
    assert.deepEqual(preview, { ...first, captures: 0, prices: 0 });
    assert.deepEqual(second, { ...preview, newHandicapZero: 0 });

    const { rows } = await pool.query(`
      SELECT c.bookmaker, c.quote_phase, c.source_url, c.provider_observed_at, c.received_at,
             o.line, o.selection, o.price
      FROM odds_collector.fixture_capture c
      JOIN odds_collector.odds o ON o.capture_id = c.id
      WHERE c.source_url = $1 ORDER BY o.selection
    `, [source + '#match=chartA']);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map(({ line, selection, price }) => [line, selection, price]), [
      ['0', 'away', '1.9800'], ['0', 'home', '1.9000'],
    ]);
    assert.equal(rows[0].bookmaker, 'Bet365');
    assert.equal(rows[0].quote_phase, 'closing');
    assert.equal(rows[0].provider_observed_at.toISOString(), close.replace('Z', '.000Z'));
    assert(rows[0].received_at > kickoffAt);
    const ahFile = 'odds_ah.csv';
    await writeFile(join(dir, ahFile), files[ahFile].map((line) => line.startsWith('chartA,16,')
      ? line.replace('1.98', '2.02')
      : line).join('\n') + '\n');
    execFileSync('zip', ['-q', archive, ahFile], { cwd: dir });
    const correction = await backfillFootballCharts(store, archive, source, signal, apply);
    const repeatedCorrection = await backfillFootballCharts(store, archive, source, signal, apply);
    assert.deepEqual(correction, { ...second, captures: 1, prices: 2 });
    assert.deepEqual(repeatedCorrection, second);
    assert.deepEqual(await store.requiredMarketCoverage([], requiredMarkets), { complete: 0, incomplete: [] });
  } finally {
    await Promise.all([pool.end(), rm(dir, { recursive: true, force: true })]);
  }
});
