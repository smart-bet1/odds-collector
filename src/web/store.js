import { readFile } from 'node:fs/promises';

export async function prepareWebSchema(pool) {
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT pg_advisory_xact_lock(hashtext('odds_collector_schema'))");
    const {
      rows: [existing],
    } = await db.query(`
      SELECT to_regnamespace('odds_collector') AS data, to_regnamespace('odds_collector_jobs') AS jobs
    `);
    if (!existing.data) await db.query('CREATE SCHEMA odds_collector');
    if (!existing.jobs) await db.query('CREATE SCHEMA odds_collector_jobs');
    await db.query(schema);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export function createWebStore(pool) {
  return {
    async completedArchiveDays(provider, start, end) {
      const { rows } = await pool.query(
        `
        SELECT to_char(fixture_date, 'YYYY-MM-DD') AS date
        FROM odds_collector.archive_day
        WHERE provider = $1 AND fixture_date >= $2 AND fixture_date < $3
      `,
        [provider, start, end],
      );
      return rows.map(({ date }) => date);
    },

    async archiveDayComplete(provider, date) {
      const { rowCount } = await pool.query(
        `
        SELECT 1 FROM odds_collector.archive_day WHERE provider = $1 AND fixture_date = $2
      `,
        [provider, date],
      );
      return rowCount > 0;
    },

    async completeArchiveDay(provider, date, fixtures) {
      await pool.query(
        `
        INSERT INTO odds_collector.archive_day (provider, fixture_date, fixtures)
        VALUES ($1, $2, $3) ON CONFLICT (provider, fixture_date) DO NOTHING
      `,
        [provider, date, fixtures],
      );
    },

    async save(provider, fixture, capture) {
      // The row lock from the upsert lets concurrent captures resolve the same fixture ID.
      const { rowCount } = await pool.query(
        `
        WITH fixture AS (
          INSERT INTO odds_collector.fixture (provider, external_id) VALUES ($1, $2)
          ON CONFLICT (provider, external_id) DO UPDATE SET external_id = EXCLUDED.external_id
          RETURNING id
        ), capture AS (
          INSERT INTO odds_collector.fixture_capture (
            fixture_id, source_url, competition, fixture_date, kickoff_at, home_team, away_team,
            home_goals, away_goals, bookmaker, quote_phase, capture_kind, capture_key
          )
          SELECT id, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14 FROM fixture
          ON CONFLICT (fixture_id, capture_key) DO NOTHING
          RETURNING id
        )
        INSERT INTO odds_collector.odds (capture_id, market, line, selection, price)
        SELECT capture.id, quote.market, quote.line, quote.selection, quote.price
        FROM capture CROSS JOIN jsonb_to_recordset($15::jsonb)
          AS quote(market text, line text, selection text, price numeric(9,4))
      `,
        [
          provider,
          fixture.externalId,
          fixture.sourceUrl,
          fixture.competition,
          fixture.fixtureDate,
          fixture.kickoffAt,
          fixture.homeTeam,
          fixture.awayTeam,
          fixture.score?.home ?? null,
          fixture.score?.away ?? null,
          fixture.bookmaker ?? null,
          fixture.quotePhase ?? null,
          capture.kind,
          capture.key,
          JSON.stringify(fixture.quotes),
        ],
      );
      return rowCount;
    },
  };
}
