import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { collectDate } from './collect.js';
import { exportRecords, openStore } from './store.js';

const usage = `node --env-file-if-exists=.env src/cli.js collect --date YYYY-MM-DD [--fixtures-only] [--db PATH]
node src/cli.js export --kind fixtures|odds|raw [--db PATH]`;

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help') {
    console.log(usage);
    return;
  }
  if (command !== 'collect' && command !== 'export') throw new Error('Expected collect or export');

  const { values } = parseArgs({
    args,
    options: {
      db: { type: 'string', default: 'data/football.sqlite' },
      ...(command === 'collect'
        ? { date: { type: 'string' }, 'fixtures-only': { type: 'boolean' } }
        : { kind: { type: 'string' } }),
    },
  });
  const key = process.env.API_FOOTBALL_KEY?.trim();
  if (command === 'collect') {
    const date = values.date;
    const time = /^\d{4}-\d{2}-\d{2}$/.test(date ?? '') ? Date.parse(date) : NaN;
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date) {
      throw new Error('Pass a valid --date YYYY-MM-DD');
    }
    if (!key) throw new Error('Set API_FOOTBALL_KEY');
    mkdirSync(dirname(values.db), { recursive: true });
  } else if (!['fixtures', 'odds', 'raw'].includes(values.kind)) {
    throw new Error('Pass --kind fixtures, odds or raw');
  }

  const db = openStore(values.db, command === 'export');
  try {
    if (command === 'export') {
      for (const record of exportRecords(db, values.kind)) {
        if (!process.stdout.write(`${JSON.stringify(record)}\n`)) await once(process.stdout, 'drain');
      }
      return;
    }
    const endpoints = values['fixtures-only'] ? ['fixtures'] : ['fixtures', 'odds'];
    for (const summary of await collectDate(db, values.date, endpoints, key)) {
      console.error(JSON.stringify(summary));
    }
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
