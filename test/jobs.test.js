import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { backup } from 'node:sqlite';
import test from 'node:test';
import { checkHealth, runJob } from '../src/jobs.js';
import { exportRecords, openStore } from '../src/store.js';

const clock = () => new Date('2026-12-31T23:50:00.000Z');

function fixtureFor(date, status = 'NS') {
  return {
    fixture: { id: Number(date.replaceAll('-', '')), date: `${date}T23:55:00.000Z`, status: { short: status } },
    league: { id: 39, name: 'Premier League' },
    score: { fulltime: status === 'FT' ? { home: 2, away: 1 } : { home: null, away: null } },
  };
}

function oddsFor(date) {
  return {
    fixture: fixtureFor(date).fixture,
    bookmakers: [{ id: 8, name: 'Bet365', bets: [{ id: 1, name: 'Match Winner', values: [
      { value: 'Home', odd: '2.10' }, { value: 'Draw', odd: '3.50' }, { value: 'Away', odd: '3.55' },
    ] }] }],
  };
}

test('line and results jobs cover UTC day boundaries, deduplicate and restore from backup', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'collector-jobs-'));
  const restoredPath = join(tempDir, 'restored.sqlite');
  const db = openStore(join(tempDir, 'live.sqlite'));
  const calls = [];
  async function* fetchPages(endpoint, date) {
    calls.push([endpoint, date]);
    const status = date === '2026-12-30' ? 'PST' : 'NS';
    const rows = endpoint === 'odds' ? [oddsFor(date)] : [fixtureFor(date, status)];
    if (date === '2026-12-30') {
      const completed = fixtureFor(date, 'FT');
      completed.fixture.id += 1000;
      rows.push(completed);
    }
    yield { page: 1, rows, body: JSON.stringify(rows), observedAt: clock().toISOString() };
  }
  try {
    assert.equal(checkHealth(db, clock(), 240).every((state) => state.stale), true);
    const line = await runJob(db, 'line', { key: 'stub', clock, fetchPages });
    assert.equal(line.event, 'line_updated');
    assert.deepEqual(calls, [
      ['fixtures', '2026-12-31'], ['odds', '2026-12-31'], ['fixtures', '2027-01-01'], ['odds', '2027-01-01'],
    ]);
    const repeat = await runJob(db, 'line', { key: 'stub', clock, fetchPages });
    assert.equal(repeat.summaries.every(({ saved }) => saved === 0), true);
    calls.length = 0;
    const results = await runJob(db, 'results', { key: 'stub', clock, fetchPages });
    assert.equal(results.event, 'results_updated');
    assert.deepEqual(calls, [['fixtures', '2026-12-30'], ['fixtures', '2026-12-31']]);
    assert.equal(checkHealth(db, clock(), 240).some((state) => state.stale || state.lastError), false);

    await backup(db, restoredPath);
    const restored = openStore(restoredPath, true);
    try {
      assert.equal([...exportRecords(restored, 'odds')].length, 2);
      const fixtures = [...exportRecords(restored, 'fixtures')];
      assert.equal(fixtures.find((fixture) => fixture.status === 'PST').fullTime, null);
      assert.deepEqual(fixtures.find((fixture) => fixture.status === 'FT').fullTime, { home: 2, away: 1 });
    } finally {
      restored.close();
    }
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('a failed attempt leaves the last success intact and becomes stale with time', async () => {
  const db = openStore(':memory:');
  try {
    async function* emptyPages() {}
    await runJob(db, 'line', { key: 'stub', clock, fetchPages: emptyPages });
    const retryClock = () => new Date('2027-01-01T04:00:00.000Z');
    async function* failedPages() {
      throw new Error('HTTP 429');
    }
    await assert.rejects(runJob(db, 'line', { key: 'stub', clock: retryClock, fetchPages: failedPages }), /HTTP 429/);
    const line = checkHealth(db, retryClock(), 240).find((state) => state.job === 'line');
    assert.equal(line.lastSucceededAt, clock().toISOString());
    assert.equal(line.stale, true);
    assert.equal(line.lastError, 'HTTP 429');
  } finally {
    db.close();
  }
});
