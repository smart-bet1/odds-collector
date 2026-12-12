import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readPages } from '../src/api.ts';
import { exportRecords, openStore, savePage } from '../src/store.ts';

const date = '2026-12-08';
const kickoff = `${date}T20:00:00.000Z`;
const beforeKickoff = `${date}T18:00:00.000Z`;

function fixture(status = 'NS') {
  return {
    fixture: { id: 1420031, date: kickoff, status: { short: status } },
    league: { id: 39, name: 'Premier League', season: 2026 },
    teams: { home: { id: 40, name: 'Liverpool' }, away: { id: 42, name: 'Arsenal' } },
    score: { fulltime: status === 'FT' ? { home: 2, away: 1 } : { home: null, away: null } },
  };
}

function bet(id, name, selections) {
  return { id, name, values: selections.map(([value, odd]) => ({ value, odd })) };
}

function odds(home = '2.10') {
  return {
    fixture: { id: fixture().fixture.id, date: kickoff },
    update: beforeKickoff,
    bookmakers: [{
      id: 8,
      name: 'Bet365',
      bets: [
        bet(1, 'Match Winner', [['Home', home], ['Draw', '3.55'], ['Away', '3.45']]),
        bet(4, 'Asian Handicap', [['Home -0.5', '2.2'], ['Away +0.5', '1.8'], ['Home 0', '1.90'], ['Away -0.0', '2.02']]),
        bet(5, 'Goals Over/Under', [['Over 2.5', '1.82'], ['Under 2.5', '2.04'], ['Over 3.5', '2.60']]),
        bet(8, 'Both Teams Score', [['Yes', '1.57'], ['No', '2.35']]),
      ],
    }],
  };
}

function page(row, observedAt = beforeKickoff) {
  return { page: 1, body: JSON.stringify({ response: [row] }), rows: [row], observedAt };
}

test('persists fixtures, the four exact markets, changes and results across restarts', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'odds-collector-'));
  const path = join(tempDir, 'football.sqlite');
  try {
    let db = openStore(path);
    try {
      savePage(db, 'fixtures', date, page(fixture()));
      assert.equal(savePage(db, 'odds', date, page(odds())).count, 4);
      assert.equal(savePage(db, 'odds', date, page(odds())).count, 0);
      assert.equal(savePage(db, 'odds', date, page(odds('2.25'))).count, 1);
      assert.equal(savePage(db, 'odds', date, page(odds())).count, 1);
      const late = page(odds('3.15'), kickoff);
      assert.deepEqual(savePage(db, 'odds', date, late), { count: 0, skipped: 1 });
      savePage(db, 'fixtures', date, page(fixture('FT'), `${date}T22:00:00.000Z`));
    } finally {
      db.close();
    }

    db = openStore(path, true);
    try {
      const snapshots = [...exportRecords(db, 'odds')];
      assert.equal(snapshots.length, 6);
      assert.equal(snapshots[0].bookmaker, 'Bet365');
      assert.equal(snapshots[0].observedAt, beforeKickoff);
      assert.deepEqual(snapshots[1].outcomes, { home: 1.9, away: 2.02 });
      assert.equal(snapshots[1].line, 0);
      assert.deepEqual(snapshots[2].outcomes, { over: 1.82, under: 2.04 });
      assert.equal(snapshots[2].line, 2.5);
      assert.deepEqual(snapshots[3].outcomes, { yes: 1.57, no: 2.35 });
      assert.deepEqual([...exportRecords(db, 'fixtures')][0].fullTime, { home: 2, away: 1 });
      const raw = [...exportRecords(db, 'raw')];
      assert.equal(raw.length, 6);
      assert.equal(raw.at(-2).observedAt, kickoff);
    } finally {
      db.close();
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('keeps unmatched and incomplete markets in raw data without substituting lines', () => {
  const db = openStore(':memory:');
  try {
    savePage(db, 'fixtures', date, page(fixture()));
    const row = odds();
    row.bookmakers[0].bets = [
      bet(4, 'Asian Handicap', [['Home -0.25', '2.2'], ['Away +0.25', '1.8']]),
      bet(5, 'Goals Over/Under', [['Over 2.5', '1.8'], ['Under 3.5', '2.0']]),
      bet(9, 'Draw No Bet', [['Home', '1.8'], ['Away', '2.0']]),
    ];
    assert.deepEqual(savePage(db, 'odds', date, page(row)), { count: 0, skipped: 1 });
    assert.equal([...exportRecords(db, 'odds')].length, 0);
    assert.deepEqual([...exportRecords(db, 'raw')].at(-1).payload.response, [row]);
  } finally {
    db.close();
  }
});

test('retrieves all odds pages and reports HTTP and API errors', async () => {
  const requested = [];
  const fetchPage = async (url, options) => {
    const current = Number(url.searchParams.get('page'));
    requested.push(current);
    assert.equal(url.host, 'v3.football.api-sports.io');
    assert.equal(url.searchParams.get('timezone'), 'UTC');
    assert.equal(options.headers['x-apisports-key'], 'test');
    return Response.json({ response: [odds()], paging: { current, total: 2 }, errors: [] });
  };
  for await (const response of readPages('odds', date, 'test', fetchPage)) {
    assert.equal(response.rows.length, 1);
    assert.match(response.observedAt, /Z$/);
  }
  assert.deepEqual(requested, [1, 2]);

  const quota = async () => Response.json({ errors: { requests: 'Quota reached' }, response: [] });
  await assert.rejects(readPages('odds', date, 'test', quota).next(), /API error \(requests\)/);

  const limited = async () => new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
  await assert.rejects(readPages('odds', date, 'test', limited).next(), /HTTP 429 \(retry after 60s\)/);
});
