import assert from 'node:assert/strict';
import test from 'node:test';
import { collectFootyCheck, matchFootyCheckFixtures } from '../src/web/footycheck-ingest.js';
import { createFootyCheckProvider, parseFootyCheckCalendar, parseFootyCheckOdds } from '../src/web/footycheck.js';

const date = '2026-12-05';
const anchor = '<a class="fc-row" href="/football/match/hannover-96-vs-hertha-bsc-2026-12-05/1576254/" data-fixture-id="1576254" data-status="finished" data-home="Hannover 96" data-away="Hertha BSC" data-league="2. Bundesliga" data-country="Germany" data-kickoff="1796499000" data-score-label="3–3">';
const calendar = `<select id="fc-sort"></select>${anchor}`;
const market = (name, prices) => `<article data-market-name="${name}"><small>Bet365</small>${prices.map(([label, price]) => `<span><b>${label}</b><em>${price}</em></span>`).join('')}</article>`;
const fixturePage = `<section data-fcgh-version="1" data-fixture-id="1576254" data-status="FT" data-kickoff="2026-12-05T20:30:00+01:00">
<strong data-fc-live-field="home-score">3</strong><strong data-fc-live-field="away-score">3</strong></section>
<h2>Stored odds explorer</h2><span class="fcmc-badge">Bet365</span><span class="fcmc-badge">2026-11-29T03:41:12Z</span>
${market('match winner', [['Home', '2.88'], ['Draw', '3.75'], ['Away', '2.10']])}
${market('asian handicap', [['Home +0', '2.20'], ['Away +0', '1.65'], ['Away +0.25', '1.90']])}
${market('goals over/under', [['Over 2.5', '1.44'], ['Under 2.5', '2.70']])}
${market('both teams score', [['Yes', '1.40'], ['No', '2.75']])}
${market('asian handicap first half', [['Home +0', '2.10'], ['Away +0', '1.70']])}`;

test('reads only supported calendars and nine full-time Bet365 prices', () => {
  const [fixture] = parseFootyCheckCalendar(calendar + anchor.replace('data-country="Germany"', 'data-country="Austria"'), date);
  assert.equal(parseFootyCheckCalendar(calendar + anchor, date).length, 1);
  assert.equal(fixture.competition, '2-bundesliga-germany');
  assert.deepEqual(fixture.score, { home: 3, away: 3 });
  assert.equal(fixture.kickoffAt.toISOString(), '2026-12-05T19:30:00.000Z');
  const snapshot = parseFootyCheckOdds(fixturePage, fixture);
  assert.equal(snapshot.bookmaker, 'Bet365');
  assert.equal(snapshot.providerObservedAt.toISOString(), '2026-11-29T03:41:12.000Z');
  assert.equal(snapshot.quotes.length, 9);
  assert.deepEqual(snapshot.quotes.filter(({ market }) => market === 'asian_handicap').map(({ line, price }) => [line, price]), [['0', '2.20'], ['0', '1.65']]);
});

test('excludes incomplete groups, post-kickoff quotes and stale match pages', () => {
  const [fixture] = parseFootyCheckCalendar(calendar, date);
  assert.equal(parseFootyCheckOdds(fixturePage.replace('1.65', '1.00'), fixture).quotes.length, 7);
  assert.equal(parseFootyCheckOdds(fixturePage.replace('Away +0</b>', 'Away -0.0</b>'), fixture).quotes.length, 9);
  assert.equal(parseFootyCheckOdds(fixturePage.replace('Away +0</b>', 'Away -0.25</b>'), fixture).quotes.length, 7);
  assert.equal(parseFootyCheckOdds(fixturePage.replace('2026-11-29', '2026-12-06'), fixture), undefined);
  assert.equal(parseFootyCheckOdds(fixturePage, fixture, new Date('2026-11-28T00:00:00Z')), undefined);
  assert.equal(parseFootyCheckOdds(fixturePage.replace('home-score">3', 'home-score">2'), fixture), undefined);
  assert.equal(parseFootyCheckOdds(fixturePage.replace('1576254', '1576255'), fixture), undefined);
  assert.equal(parseFootyCheckOdds(fixturePage.replace('data-status="FT"', 'data-status="NS"'), fixture), undefined);
  assert.throws(() => parseFootyCheckCalendar('<html>unavailable</html>', date), /Unexpected FootyCheck calendar/);
});

test('reads UTC kickoff and score from the match page for legacy calendar cards', async () => {
  const [fixture] = parseFootyCheckCalendar(calendar, date);
  const calendarUrl = `https://footycheck.com/football/date/${date}/`;
  const legacy = `<link rel="canonical" href="${calendarUrl}">
    <article class="card" data-status="upcoming"><a href="${new URL(fixture.sourceUrl).pathname}">
    <span>Germany · 2. Bundesliga</span><strong>Hannover 96</strong><strong>Hertha BSC</strong></a></article>`;
  const provider = createFootyCheckProvider(async (url) => new Response(url === calendarUrl ? legacy : fixturePage));
  assert.deepEqual(await provider.calendar(date, new AbortController().signal), [fixture]);
});

test('matches only unique PrimaTips fixtures with the same kickoff and final score', () => {
  const [fixture] = parseFootyCheckCalendar(calendar, date);
  const candidate = { ...fixture, awayTeam: 'Hertha Berlin', homeGoals: 3, awayGoals: 3, fixtureId: 'target' };
  assert.deepEqual(matchFootyCheckFixtures([candidate], [fixture]), [{ candidate, fixture }]);
  assert.deepEqual(matchFootyCheckFixtures([candidate, { ...candidate, fixtureId: 'another' }], [fixture]), []);
  assert.deepEqual(matchFootyCheckFixtures([candidate], [fixture, { ...fixture, externalId: 'duplicate' }]), []);
  assert.deepEqual(matchFootyCheckFixtures([{ ...candidate, homeGoals: 2 }], [fixture]), []);
  assert.deepEqual(matchFootyCheckFixtures([{ ...candidate, kickoffAt: '2026-12-05T19:31:00Z' }], [fixture]), []);
});

test('measures all nine prices from source and merged markets independently without writing in dry run', async () => {
  const [fixture] = parseFootyCheckCalendar(calendar, date);
  const snapshot = parseFootyCheckOdds(fixturePage, fixture);
  const candidate = { ...fixture, homeGoals: 3, awayGoals: 3, fixtureId: 'target', completeMarkets: ['1x2', 'totals', 'btts'] };
  const store = { footyCheckFixtures: async () => [candidate], saveFootyCheck: () => assert.fail('dry-run write') };
  const provider = {
    calendarDates: async () => new Set([date]), calendar: async () => [fixture],
    odds: async () => ({ ...snapshot, quotes: snapshot.quotes.filter(({ market }) => market === 'asian_handicap') }),
  };
  const result = await collectFootyCheck(provider, store, date, date, { dryRun: true, signal: new AbortController().signal });
  assert.deepEqual(result.leagues['2-bundesliga-germany'], {
    fixtures: 1, fixturesOnIndexedDates: 1, completeBefore: 0, matchedWithOdds: 1, footyCheckNine: 0, addedComplete: 1, completeAfter: 1,
    handicapZeroBefore: 0, footyCheckHandicapZero: 1, addedHandicapZero: 1,
  });
});
