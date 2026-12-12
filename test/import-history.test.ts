import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const importer = fileURLToPath(new URL('../src/import-history.ts', import.meta.url));
const germanySample = 'fc-odds-archive-sample-germany2-2024-25.zip';
const estoniaSample = 'fc-odds-archive-sample-estonia-2021.zip';
const open = '2024-08-02T18:00:00Z';
const close = '2024-08-02T21:59:00Z';
const kickoff = '2024-08-02T22:00:00Z';

test('imports the four exact prematch markets and repeats without duplicate snapshots', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'odds-history-'));
  t.after(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const cache = join(directory, 'cache');
  mkdirSync(cache);

  const tables = {
    'matches.csv': [
      'op_id,league_name,season,match_date,kickoff_time,home_team,away_team,home_goals,away_goals',
      'included,2. Bundesliga,2024-2025,2024-08-02,22:00,Schalke,Hertha,2,1',
      'excluded,2. Bundesliga,2024-2025,2024-08-03,21:00,Hertha,Schalke,0,1',
    ],
    'odds_1x2.csv': [
      'op_id,scope,bookmaker_id,bookmaker,open_at,close_at,open_home,open_draw,open_away,close_home,close_draw,close_away',
      `included,ft,1,"Book, One",${open},${close},2.4,3.8,2.6,2.9,3.5,2.25`,
      `included,ft,2,Book Two,${open},${kickoff},2.4,3.8,2.6,2.9,3.5,2.25`,
      `included,ht,3,Book Three,${open},${close},2.4,3.8,2.6,2.9,3.5,2.25`,
      `included,ft,4,Book Four,${open},2024-08-02T21:59:00,2.4,3.8,2.6,2.9,3.5,2.25`,
    ],
    'odds_ah.csv': [
      'op_id,bookmaker_id,bookmaker,line,open_at,close_at,open_home,open_away,close_home,close_away',
      `included,1,Book,0,${open},${close},1.86,2.10,1.9,2.05`,
      `included,1,Book,0.5,${open},${close},1.45,3.5,1.5,3.2`,
    ],
    'odds_ou.csv': [
      'op_id,scope,bookmaker_id,bookmaker,line,open_at,close_at,open_over,open_under,close_over,close_under',
      `included,ft,1,Book,2.5,${open},${close},1.89,2.01,1.8,2.12`,
      `included,ft,1,Book,3.5,${open},${close},3,1.4,3.3,1.35`,
    ],
    'odds_bts.csv': [
      'op_id,bookmaker_id,bookmaker,open_at,close_at,open_yes,open_no,close_yes,close_no',
      `included,1,Book,${close},${close},1.7,2.15,1.7,2.15`,
      `included,2,Book Two,${open},${close},1.7,2.15,1.7,`,
    ],
  };
  for (const [file, rows] of Object.entries(tables)) {
    writeFileSync(join(directory, file), `${rows.join('\n')}\n`);
  }
  execFileSync('zip', ['-q', join(cache, germanySample), ...Object.keys(tables)], { cwd: directory });
  writeFileSync(join(directory, 'matches.csv'), `${tables['matches.csv'][0]}\n`);
  execFileSync('zip', ['-q', join(cache, estoniaSample), 'matches.csv'], { cwd: directory });

  const args = [importer, '--output-dir', directory, '--offline', '--from', '2024-08-03', '--until', '2024-08-04'];
  const summary = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }));
  assert.equal(summary.matches, 1);
  assert.equal(summary.complete, 1);
  assert.equal(summary.first_match_day, '2024-08-03');
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' })), summary);

  const db = new DatabaseSync(summary.database, { readOnly: true });
  try {
    const quotes = db.prepare('SELECT * FROM odds ORDER BY market, recorded_at').all();
    assert.deepEqual(quotes.map(({ market, line }) => [market, line]), [
      ['1x2', null], ['1x2', null], ['asian_handicap', 0], ['asian_handicap', 0], ['btts', null],
      ['total_goals', 2.5], ['total_goals', 2.5],
    ]);
    assert.equal(quotes[0].bookmaker, 'Book, One');
    assert.deepEqual(quotes.slice(0, 2).map(({ recorded_at }) => Date.parse(recorded_at)), [Date.parse(open), Date.parse(close)]);
    assert.deepEqual(JSON.parse(quotes[0].outcomes_json), { home: 2.4, draw: 3.8, away: 2.6 });
    assert.ok(quotes.every((quote) => quote.source_url.endsWith(germanySample)));
    assert.ok(quotes.every((quote) => Date.parse(quote.recorded_at) < Date.parse(kickoff)));
  } finally {
    db.close();
  }
});
