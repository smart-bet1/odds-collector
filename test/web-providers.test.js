import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readWebConfig } from '../src/web/worker.js';
import { readOddsHistoryCalendar, readOddsHistoryQuotes } from '../src/web/odds-history.js';
import { readSgoddsCalendar, readSgoddsQuotes } from '../src/web/sgodds.js';

it('keeps the home handicap and picks only Pinnacle closing prices', () => {
  const [fixture] = readOddsHistoryCalendar(
    `<title>Premier League closing odds – December 2026 results (Pinnacle)</title>
    <tr class="m" data-h="Brighton &amp; Hove Albion" data-a="Everton"><td><time datetime="2026-12-02T20:00:00+00:00">20:00</time></td><td class="teams"><a href="../match/2026-12-02-brighton-vs-everton">Match</a> <span class="score">2-1</span></td></tr>`,
    '2026-12-02',
  );
  assert.partialDeepStrictEqual(fixture, {
    bookmaker: 'pinnacle',
    quotePhase: 'closing',
    kickoffAt: new Date('2026-12-02T20:00:00Z'),
    homeTeam: 'Brighton & Hove Albion',
    score: { home: 2, away: 1 },
  });
  if (!fixture) throw new Error('Missing match');
  assert.deepEqual(
    readOddsHistoryQuotes(
      `<link rel="canonical" href="${fixture.sourceUrl}">
    <h2>Closing odds</h2><h3>Asian handicap</h3><table><tbody><tr>
    <th>+0.25</th><td><span class="up">▲</span>1.955<div class="op">open 1.920</div></td>
    <td>1.935<div class="op">open 1.950</div></td></tr></tbody></table>`,
      fixture,
    ),
    [
      { market: 'asian_handicap', line: '0.25', selection: 'home', price: '1.955' },
      { market: 'asian_handicap', line: '0.25', selection: 'away', price: '1.935' },
    ],
  );
});

it('uses the Sgodds archive date, skips restricted markets and tolerates ad markup', () => {
  const archive = 'https://sgodds.com/football/results-past-odds';
  const {
    fixtures: [fixture],
    next,
  } = readSgoddsCalendar(
    `<div class="col-12 lead font-weight-bold">Thu, 3 Dec 2026</div>
    <div class="row border-bottom m-0"><div class="col-sm-2 py-1">English Premier</div>
    <a href="${archive}/Everton-vs-Fulham-10">Everton vs Fulham</a>
    <div class="col-4 col-sm-2"><div class="row"><div class="col py-1">1-0</div><div class="col py-1">2-1</div></div></div>
    <a class="page-link" href="${archive}/page/2">»</a>`,
    '2026-12-03',
  );
  assert.equal(next, `${archive}/page/2`);
  assert.partialDeepStrictEqual(fixture, {
    bookmaker: 'singapore-pools',
    quotePhase: 'closing',
    kickoffAt: null,
    fixtureDate: '2026-12-03',
  });
  if (!fixture) throw new Error('Missing match');
  const heading = (market) => `<div class="col border font-weight-bold py-1">${market}</div>`;
  const row = (selection, close) => `
    <div class="col-4 border-right table-active py-1 text-center">${selection}</div>
    <span data-ad-placeholder="true"></span>
    <div class="col-2 py-1">2.95</div>
    <div class="col-2 font-weight-bold py-1">${close}</div>`;
  const html = `<h1 class="mt-1">Everton vs Fulham <small class="text-muted">(3 Dec 2026)</small></h1>
    ${heading('Asian Handicap (Account Only)')}${row('Everton', '1.90')}
    ${heading('01 | 1X2')}${row('Everton', '2.10')}${row('Draw', '3.20')}${row('Fulham', '3.40')}
    ${heading('04 | Pick The Score')}${row('<small>Any Other Score</small>', '18.00')}
    ${heading('Halftime Total Goals Over/Under 0.5')}${row('Over 0.5', '1.34')}${row('Under 0.5', '-')}`;
  assert.deepEqual(readSgoddsQuotes(html, fixture), [
    { market: '1x2', line: '', selection: 'home', price: '2.10' },
    { market: '1x2', line: '', selection: 'draw', price: '3.20' },
    { market: '1x2', line: '', selection: 'away', price: '3.40' },
    { market: 'correct_score', line: '', selection: 'any_other', price: '18.00' },
    { market: 'first_half_totals', line: '0.5', selection: 'over', price: '1.34' },
  ]);
  assert.throws(
    () => readSgoddsQuotes(html, { ...fixture, fixtureDate: '2026-12-02' }),
    /fixture mismatch/,
  );
});

it('accepts a completed Singapore archive day while it is still the same UTC day', () => {
  const env = {
    ODDS_DATABASE_URL: 'postgres://localhost/odds',
    ODDS_WEB_PROVIDER: 'sgodds',
    ODDS_WEB_ARCHIVE_DATE: '2026-03-19',
  };
  const time = new Date('2026-03-19T18:00:00Z');
  assert.equal(readWebConfig(env, time).archiveDate, '2026-03-19');
  assert.throws(
    () => readWebConfig({ ...env, ODDS_WEB_ARCHIVE_DATE: '2026-03-20' }, time),
    /in the past/,
  );
  assert.throws(
    () => readWebConfig({ ...env, ODDS_WEB_PROVIDER: 'odds-history' }, time),
    /in the past/,
  );
});

it('FootyCheck defaults off and can only run beside continuous PrimaTips', () => {
  const env = { ODDS_DATABASE_URL: 'postgres://localhost/odds_test' };
  assert.equal(readWebConfig(env).footyCheckEnabled, false);
  assert.equal(readWebConfig({ ...env, ODDS_WEB_FOOTYCHECK: 'true' }).footyCheckEnabled, true);
  assert.throws(() => readWebConfig({ ...env, ODDS_WEB_ARCHIVE_DATE: '2021-12-10', ODDS_WEB_FOOTYCHECK: 'true' }), /requires the continuous PrimaTips worker/);
});
