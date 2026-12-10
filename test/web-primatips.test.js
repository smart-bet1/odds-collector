import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { archiveDates } from '../src/web/observation.js';
import { readCalendar, readFixture } from '../src/web/primatips.js';

const date = '2025-03-16';
const calendar = `<title>Football Tips for Mar 16, 2025 | PrimaTips.com</title>
  <div class="game-head">Teams</div>
  <a id="g_864869" href="/tip/karlsruher-ulm-1846-2-bundesliga-germany-864869" class="game">
    <span class="res rsl"><span class="r">0</span> <span class="sp">-</span> <span class="r">0</span></span>
  </a>`;
const fixturePage = `<h1 class="game-league">2. Bundesliga - <span>Germany</span></h1>
  <div class="game-time">Sunday, 16.03.2025<br/><span>12:30</span></div>
  <div class="team-flag-left"><h1>Karlsruher</h1></div>
  <div class="team-flag-right"><h1>Ulm 1846</h1></div>
  <td>12:30 (13:30&nbsp;local time)</td>
  <table class="odds">
    <tr><th class="odds-type" colspan="2">Both Teams to Score</th><th>BTS</th><th>OTS</th></tr>
    <tr><td class="bookmaker"><span class="dce">Coefficient</span></td><td class="odd">&nbsp;</td>
      <td class="odd up">1.80</td><td class="odd down">1.91</td></tr>
    <tr><td class="bookmaker">Probability</td><td>59%</td><td>41%</td></tr>
  </table>`;

describe('PrimaTips', () => {
  it('maps the published prices and full-time result with a UTC kickoff', () => {
    const [fixture] = readCalendar(calendar, date);
    if (!fixture) throw new Error('fixture expected');
    const actual = readFixture(fixturePage, date, fixture);
    assert.partialDeepStrictEqual(actual, {
      externalId: '864869',
      kickoffAt: new Date('2025-03-16T12:30:00Z'),
      score: { home: 0, away: 0 },
      quotes: [
        { market: 'btts', line: '', selection: 'yes', price: '1.80' },
        { market: 'btts', line: '', selection: 'no', price: '1.91' },
      ],
    });
    assert.equal(readCalendar(calendar.replace('res rsl', 'res live'), date)[0]?.score, null);
  });

  it('verifies the dated heading when PrimaTips uses its Today title', () => {
    const today = calendar.replace(
      'Football Tips for Mar 16, 2025 | PrimaTips.com</title>',
      'Football Tips for Today | PrimaTips.com</title><h1 id="dn-title">\nSunday, March 16, 2025</h1>',
    );
    assert.equal(readCalendar(today, date).length, 1);
    assert.throws(() => readCalendar(today, '2025-03-17'), /calendar date mismatch/);
    const missingHeading = today.replace('id="dn-title"', 'id="other-title"');
    assert.throws(() => readCalendar(missingHeading, date), /calendar date mismatch/);
  });

  it('detects unparsed matches and accepts a calendar without pilot competitions', () => {
    assert.throws(
      () => readCalendar(calendar.replace('class="game"', 'class="new-game"'), date),
      /Unparsed PrimaTips fixtures/,
    );
    assert.throws(
      () => readCalendar(calendar.replace('class="game-head"', 'class="new-head"'), date),
      /calendar structure missing/,
    );
    assert.deepEqual(
      readCalendar(calendar.replace('2-bundesliga-germany', 'another-league'), date),
      [],
    );
  });

  it('allows an explicit unpublished calendar for refresh while protecting archive completion', () => {
    const unpublished = calendar.split('  <div')[0] +
      '<div class="no-data">No matches for the selected&nbsp;date!</div>';
    assert.deepEqual(readCalendar(unpublished, date, { allowUnpublished: true }), []);
    assert.throws(() => readCalendar(unpublished, date), /calendar structure missing/);
    assert.throws(
      () => readCalendar(unpublished.replace('no-data', 'wrong'), date, { allowUnpublished: true }),
      /calendar structure missing/,
    );
  });

  it('reads finished refresh scores without parsing their odds', () => {
    const [fixture] = readCalendar(calendar, date);
    const page = fixturePage.replace('1.80', '1.00');
    const capture = readFixture(page, date, fixture, {
      refresh: true, now: () => new Date('2025-03-16T15:00:00Z'),
    });
    assert.deepEqual(capture.score, { home: 0, away: 0 });
    assert.deepEqual(capture.quotes, []);
    assert.throws(() => readFixture(page, date, fixture));
  });

  it('rejects a wrong calendar day, a switched fixture day and an impossible price', () => {
    assert.throws(() => readCalendar(calendar, '2025-03-17'), /calendar date mismatch/);
    const [fixture] = readCalendar(calendar, date);
    assert(fixture);
    assert.throws(
      () => readFixture(fixturePage.replace('16.03.2025', '17.03.2025'), date, fixture),
      /fixture date/,
    );
    assert.throws(() => readFixture(fixturePage.replace('1.80', '0.99'), date, fixture));
  });
});

it('covers five calendar years even across leap day', () => {
  const dates = archiveDates('2024-02-29');
  assert.equal(dates.length, 1827);
  assert.equal(dates[0], '2019-02-28');
  assert(dates.includes('2020-02-29'));
  assert.equal(dates.at(-1), '2024-02-28');
});
