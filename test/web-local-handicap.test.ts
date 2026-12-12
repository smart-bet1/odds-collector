import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import pg from 'pg';
import { parseLocalObservationKey } from '../src/web/local-handicap-source.ts';
import { readLocalHandicap } from '../src/web/local-handicap.ts';
import { createWebStore, prepareWebSchema } from '../src/web/store.ts';

const csvHeader = 'collector_fixture_id,competition,season,kickoff_utc,home,away,home_goals,away_goals,candidate_source_urls,local_source_match_ids';
const sourceUrl = 'https://www.kaggle.com/datasets/archangel0x01/football-asian-handicap-odds-movements';
const kickoff = '2024-08-02T18:30:00Z';
const recordedAt = '2024-08-02T18:29:00Z';

function archive(t, fixtureId) {
  const csv = `${csvHeader}\n${fixtureId},2-bundesliga-germany,2024/25,${kickoff},Koln,Hamburger,1,2,${sourceUrl},vig-handicap:1\n`;
  const directory = mkdtempSync(join(tmpdir(), 'local-handicap-'));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const sqlite = join(directory, 'archive.sqlite');
  const db = new DatabaseSync(sqlite);
  try {
    db.exec(`
      CREATE TABLE matches (match_id, competition, season, kickoff_at, home, away, home_goals, away_goals);
      CREATE TABLE odds (match_id, market, line, source_url, bookmaker, bookmaker_id, recorded_at, outcomes_json);
      INSERT INTO matches VALUES ('vig-handicap:1', '2. Bundesliga', '2024-2025',
        '${kickoff}', 'FC Koln', 'Hamburger SV', 1, 2);
    `);
    const save = db.prepare("INSERT INTO odds VALUES ('vig-handicap:1', 'asian_handicap', ?, ?, ?, ?, ?, ?)");
    for (const [line, url, book, time, outcomes] of [
      [0, sourceUrl, 'Pinnacle', recordedAt, { home: 2, away: 1.8 }],
      [0, sourceUrl, 'Singbet', recordedAt, { home: 2.1, away: 1.8 }],
      [0, sourceUrl, 'Pinnacle', '2024-08-02T18:29:20Z', { home: 2 }],
      [0, sourceUrl, 'Singbet', '2024-08-02T18:29:20Z', { away: 1.9 }],
      [-0.5, sourceUrl, 'Pinnacle', '2024-08-02T18:29:30Z', { home: 2.2, away: 1.75 }],
      [0, 'https://example.test/other', 'Pinnacle', '2024-08-02T18:29:40Z', { home: 1.6, away: 2.3 }],
      [0, sourceUrl, 'Singbet', kickoff, { home: 2.3, away: 1.8 }],
    ]) save.run(line, url, book, book.toLowerCase(), time, JSON.stringify(outcomes));
  } finally {
    db.close();
  }
  return { csv, sqlite };
}

test('reads one paired zero observation at a known pre-match time from the audited source', (t) => {
  const fixtureId = 'c5a99656-1c9a-4c28-9ce6-b61156863e5d';
  const { csv, sqlite } = archive(t, fixtureId);
  const { offers: [offer], rejected } = readLocalHandicap(csv, sqlite);
  assert.deepEqual(rejected, []);
  assert.equal(offer.bookmaker, 'Pinnacle');
  assert.equal(offer.quote_phase, null);
  assert.deepEqual([offer.home_price, offer.away_price], [2, 1.8]);
  assert.deepEqual(parseLocalObservationKey(offer.capture_key), [sourceUrl, 'vig-handicap:1', 'pinnacle', recordedAt]);

  for (const invalid of [csv.replace('Koln,Hamburger,1,2', 'Hamburger,Koln,2,1'), csv.replace('2024/25', '2023/24')]) {
    assert.equal(readLocalHandicap(invalid, sqlite).rejected.length, 1);
  }
  assert.throws(() => readLocalHandicap(csv + csv.split('\n')[1], sqlite), /Duplicate/);
});

const connectionString = process.env.ODDS_TEST_DATABASE_URL;
test('stages both prices atomically on the existing fixture and can be retried', { skip: !connectionString }, async (t) => {
  const pool = new pg.Pool({ connectionString });
  try {
    await prepareWebSchema(pool);
    const store = createWebStore(pool);
    const fixture = {
      externalId: 'sma-174-test', sourceUrl: 'https://primatips.com/tip/sma-174-test',
      competition: '2-bundesliga-germany', fixtureDate: '2024-08-02', kickoffAt: new Date(kickoff),
      homeTeam: 'Koln', awayTeam: 'Hamburger', score: { home: 1, away: 2 }, quotes: [],
    };
    await store.save('primatips', fixture, { kind: 'archive', key: 'archive:2024-08-02' });
    const { rows: [{ id }] } = await pool.query("SELECT id FROM odds_collector.fixture WHERE external_id = 'sma-174-test'");
    const { csv, sqlite } = archive(t, id);
    const { offers } = readLocalHandicap(csv, sqlite);
    assert.deepEqual(await store.saveLocalHandicap(offers, false), {
      matched: 1, already_staged: 0, prices_written: 0, unmatched: [],
    });
    assert.deepEqual(await store.saveLocalHandicap([{ ...offers[0], away_goals: 0 }], true), {
      matched: 0, already_staged: 0, prices_written: 0, unmatched: [id],
    });
    assert.deepEqual(await Promise.all([store.saveLocalHandicap(offers, true), store.saveLocalHandicap(offers, true)])
      .then(reports => reports.map(({ prices_written }) => prices_written).sort()), [0, 2]);
    assert.deepEqual(await store.saveLocalHandicap(offers, true), {
      matched: 1, already_staged: 1, prices_written: 0, unmatched: [],
    });
    const { rows } = await pool.query(`
      SELECT o.market, o.line, o.selection, o.price, c.source_url, c.bookmaker, c.quote_phase
      FROM odds_collector.fixture_capture c JOIN odds_collector.odds o ON o.capture_id = c.id
      WHERE c.fixture_id = $1 ORDER BY o.selection
    `, [id]);
    assert.deepEqual(rows, [
      { market: 'asian_handicap', line: '0', selection: 'away', price: '1.8000',
        source_url: sourceUrl, bookmaker: 'Pinnacle', quote_phase: null },
      { market: 'asian_handicap', line: '0', selection: 'home', price: '2.0000',
        source_url: sourceUrl, bookmaker: 'Pinnacle', quote_phase: null },
    ]);
  } finally {
    await pool.end();
  }
});
