import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { collectDate } from './collect.ts';
import { exportRecords, openStore } from './store.ts';

const usage = `node --env-file-if-exists=.env src/cli.ts collect --date YYYY-MM-DD [--fixtures-only] [--db PATH]
node src/cli.ts export --kind fixtures|odds|raw [--db PATH]`;

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help') {
    console.log(usage);
    return;
  }
  if (command === 'export') {
    const { values: { db: path, kind } } = parseArgs({
      args,
      options: { db: { type: 'string', default: 'data/football.sqlite' }, kind: { type: 'string' } },
    });
    if (kind !== 'fixtures' && kind !== 'odds' && kind !== 'raw') {
      throw new Error('Pass --kind fixtures, odds or raw');
    }
    const db = openStore(path, true);
    try {
      for (const record of exportRecords(db, kind)) {
        if (!process.stdout.write(`${JSON.stringify(record)}\n`)) await once(process.stdout, 'drain');
      }
    } finally {
      db.close();
    }
    return;
  }
  if (command !== 'collect') throw new Error('Expected collect or export');

  const { values: { db: path, date, 'fixtures-only': fixturesOnly } } = parseArgs({
    args,
    options: {
      db: { type: 'string', default: 'data/football.sqlite' },
      date: { type: 'string' },
      'fixtures-only': { type: 'boolean' },
    },
  });
  const time = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(date) : NaN;
  if (!date || !Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) {
    throw new Error('Pass a valid --date YYYY-MM-DD');
  }
  const key = process.env.API_FOOTBALL_KEY?.trim();
  if (!key) throw new Error('Set API_FOOTBALL_KEY');
  mkdirSync(dirname(path), { recursive: true });

  const db = openStore(path);
  try {
    const endpoints = fixturesOnly ? ['fixtures'] as const : ['fixtures', 'odds'] as const;
    for (const summary of await collectDate(db, date, endpoints, key)) {
      console.error(JSON.stringify(summary));
    }
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
