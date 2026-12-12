import { createHash } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { Endpoint, ProviderPage } from './api.ts';
import { parseFixture, parseOdds, type StoredFixture } from './parse.ts';

const source = 'api-football';

export function openStore(path: string, readOnly = false) {
  const db = new DatabaseSync(path, { readOnly });
  if (readOnly) return db;
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS captures (
        id INTEGER PRIMARY KEY,
        endpoint TEXT NOT NULL,
        date TEXT NOT NULL,
        page INTEGER NOT NULL,
        observed_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        digest TEXT NOT NULL,
        body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS captures_lookup ON captures(endpoint, date, page, id DESC);

      CREATE TABLE IF NOT EXISTS fixtures (
        fixture_id INTEGER PRIMARY KEY,
        capture_id INTEGER NOT NULL REFERENCES captures(id),
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS odds (
        id INTEGER PRIMARY KEY,
        fixture_id INTEGER NOT NULL REFERENCES fixtures(fixture_id),
        bookmaker_id INTEGER NOT NULL,
        market TEXT NOT NULL,
        capture_id INTEGER NOT NULL REFERENCES captures(id),
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS odds_lookup ON odds(fixture_id, bookmaker_id, market, id DESC);

      CREATE TABLE IF NOT EXISTS job_state (
        name TEXT PRIMARY KEY,
        last_started_at TEXT NOT NULL,
        last_succeeded_at TEXT,
        last_error TEXT,
        last_summary TEXT
      );
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function savePage(db: DatabaseSync, endpoint: Endpoint, date: string, page: ProviderPage) {
  const { observedAt, body, rows } = page;
  const digest = createHash('sha256').update(body).digest('hex');
  db.exec('BEGIN IMMEDIATE');
  try {
    const lastCapture = db.prepare(`
      SELECT digest FROM captures WHERE endpoint = ? AND date = ? AND page = ? ORDER BY id DESC LIMIT 1
    `).get(endpoint, date, page.page);
    const receivedAt = new Date().toISOString();
    const capture = lastCapture?.digest === digest ? null : db.prepare(`
      INSERT INTO captures(endpoint, date, page, observed_at, received_at, digest, body)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(endpoint, date, page.page, observedAt, receivedAt, digest, body);
    let count = 0;
    let skipped = 0;
    if (capture) {
      const captureId = capture.lastInsertRowid;
      if (endpoint === 'fixtures') {
        const saveFixture = db.prepare(`
          INSERT INTO fixtures(fixture_id, capture_id, data) VALUES (?, ?, ?)
          ON CONFLICT(fixture_id) DO UPDATE SET capture_id = excluded.capture_id, data = excluded.data
          WHERE fixtures.data <> excluded.data
            AND excluded.capture_id > fixtures.capture_id
            AND (SELECT observed_at FROM captures WHERE id = excluded.capture_id) >=
                (SELECT observed_at FROM captures WHERE id = fixtures.capture_id)
        `);
        for (const row of rows) {
          const fixture = parseFixture(row);
          if (!fixture) {
            skipped += 1;
            continue;
          }
          count += Number(saveFixture.run(fixture.fixtureId, captureId, JSON.stringify(fixture)).changes);
        }
      } else {
        const findFixture = db.prepare('SELECT data FROM fixtures WHERE fixture_id = ?');
        const lastSnapshot = db.prepare(`
          SELECT odds.data, captures.observed_at FROM odds
          JOIN captures ON captures.id = odds.capture_id
          WHERE fixture_id = ? AND bookmaker_id = ? AND market = ? ORDER BY odds.id DESC LIMIT 1
        `);
        const addSnapshot = db.prepare('INSERT INTO odds(fixture_id, bookmaker_id, market, capture_id, data) VALUES (?, ?, ?, ?, ?)');
        for (const row of rows) {
          const fixtureId = (row as { fixture?: { id?: SQLInputValue } | null } | null)?.fixture?.id;
          const fixture = findFixture.get(fixtureId ?? null);
          const storedFixture: StoredFixture | undefined = fixture && JSON.parse(fixture.data as string);
          let found = false;
          for (const snapshot of parseOdds(row, observedAt, storedFixture)) {
            found = true;
            const key = [snapshot.fixtureId, snapshot.bookmakerId, snapshot.market] as const;
            const data = JSON.stringify(snapshot);
            const previous = lastSnapshot.get(...key);
            if ((typeof previous?.observed_at === 'string' && previous.observed_at > observedAt) || previous?.data === data) continue;
            count += Number(addSnapshot.run(...key, captureId, data).changes);
          }
          if (!found) skipped += 1;
        }
      }
    }
    db.exec('COMMIT');
    return { count, skipped };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function* exportRecords(db: DatabaseSync, kind: 'raw' | 'odds' | 'fixtures') {
  if (kind === 'raw') {
    for (const row of db.prepare('SELECT * FROM captures ORDER BY id').iterate()) {
      yield {
        source, endpoint: row.endpoint, date: row.date, page: row.page,
        observedAt: row.observed_at, receivedAt: row.received_at, payload: JSON.parse(row.body as string) as unknown,
      };
    }
    return;
  }
  const table = kind === 'odds' ? 'odds' : 'fixtures';
  const order = kind === 'odds' ? 'entries.id' : 'entries.fixture_id';
  for (const row of db.prepare(`
    SELECT entries.data, captures.observed_at, captures.received_at
    FROM ${table} AS entries JOIN captures ON captures.id = entries.capture_id
    ORDER BY ${order}
  `).iterate()) {
    yield {
      version: 1, source, observedAt: row.observed_at, receivedAt: row.received_at, ...JSON.parse(row.data as string) as Record<string, unknown>,
    };
  }
}
