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

const latestPrimaTipsCapture = `
  JOIN LATERAL (
    SELECT competition, fixture_date, kickoff_at, home_team, away_team, home_goals, away_goals
    FROM odds_collector.fixture_capture
    WHERE fixture_id = c.fixture_id AND (
      capture_kind = 'refresh' OR capture_key = 'archive:' || to_char(fixture_date, 'YYYY-MM-DD')
    )
    ORDER BY received_at DESC, id DESC
    LIMIT 1
  ) latest ON ROW(latest.competition, latest.fixture_date, latest.kickoff_at,
    latest.home_team, latest.away_team, latest.home_goals, latest.away_goals)
    = ROW(c.competition, c.fixture_date, c.kickoff_at, c.home_team, c.away_team,
          c.home_goals, c.away_goals)
`;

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

    async oddsHistoryDates(start, end, settledBefore) {
      const { rows } = await pool.query(
        `
        SELECT DISTINCT to_char(c.fixture_date, 'YYYY-MM-DD') AS date
        FROM odds_collector.fixture_capture c
        JOIN odds_collector.fixture f ON f.id = c.fixture_id
        JOIN odds_collector.archive_day a ON a.provider = f.provider AND a.fixture_date = c.fixture_date
        WHERE f.provider = 'primatips' AND c.competition = 'premier-league-england'
          AND c.capture_key = 'archive:' || to_char(c.fixture_date, 'YYYY-MM-DD')
          AND c.kickoff_at IS NOT NULL
          AND c.home_goals IS NOT NULL AND c.away_goals IS NOT NULL
          AND c.fixture_date >= $1 AND c.fixture_date < $2
          AND (c.fixture_date >= $3 OR NOT EXISTS (
            SELECT 1 FROM odds_collector.archive_day d
            WHERE d.provider = 'odds-history-ah-zero' AND d.fixture_date = c.fixture_date
          ))
        ORDER BY date DESC
        `,
        [start, end, settledBefore],
      );
      return rows.map(({ date }) => date);
    },

    async completedPrimaTipsFixtures(date) {
      const { rows } = await pool.query(`
        SELECT c.fixture_id AS "fixtureId", c.id AS "captureId", c.competition,
               c.kickoff_at AS "kickoffAt", c.home_team AS "homeTeam", c.away_team AS "awayTeam",
               c.home_goals AS "homeGoals", c.away_goals AS "awayGoals"
        FROM odds_collector.fixture_capture c
        JOIN odds_collector.fixture f ON f.id = c.fixture_id AND f.provider = 'primatips'
        ${latestPrimaTipsCapture}
        JOIN odds_collector.archive_day d ON d.provider = f.provider AND d.fixture_date = c.fixture_date
        WHERE c.fixture_date = $1 AND c.capture_key = 'archive:' || to_char(c.fixture_date, 'YYYY-MM-DD')
          AND c.kickoff_at IS NOT NULL AND c.home_goals IS NOT NULL AND c.away_goals IS NOT NULL
      `, [date]);
      return rows;
    },

    async saveFootballCharts(candidate, fixture, { key, bookmaker, providerObservedAt, quotes }) {
      const { prices } = await saveCapture(
        { ...fixture, bookmaker, quotePhase: 'closing', providerObservedAt, quotes },
        { kind: 'archive', key },
        `
          SELECT c.fixture_id AS id
          FROM odds_collector.fixture_capture c
          ${latestPrimaTipsCapture}
          WHERE c.id = $14
        `,
        [candidate.captureId],
      );
      return prices;
    },

    async requiredMarketCoverage(fixtureIds, markets) {
      const { rows } = await pool.query(`
        WITH definitions AS (
          SELECT market, line, outcomes
          FROM jsonb_to_recordset($2::jsonb) AS definition(market text, line text, outcomes text[])
        ), eligible AS (
          SELECT DISTINCT c.fixture_id
          FROM odds_collector.fixture_capture c
          ${latestPrimaTipsCapture}
          WHERE c.fixture_id = ANY($1::uuid[])
            AND c.capture_key = 'archive:' || to_char(c.fixture_date, 'YYYY-MM-DD')
        ), complete AS (
          SELECT c.fixture_id, d.market
          FROM odds_collector.fixture_capture c
          JOIN odds_collector.odds o ON o.capture_id = c.id
          JOIN definitions d ON d.market = o.market AND d.line = o.line
            AND o.selection = ANY(d.outcomes)
          WHERE c.fixture_id IN (SELECT fixture_id FROM eligible)
            AND c.capture_kind = 'archive' AND o.price >= 1.01
          GROUP BY c.fixture_id, c.id, d.market, d.outcomes
          HAVING count(*) = cardinality(d.outcomes)
        )
        SELECT f.id AS "fixtureId", f.external_id AS "primaTipsId",
          ARRAY(
            SELECT d.market FROM definitions d
            WHERE NOT EXISTS (SELECT 1 FROM complete c WHERE c.fixture_id = f.id AND c.market = d.market)
            ORDER BY d.market
          ) AS "missingMarkets"
        FROM odds_collector.fixture f
        WHERE f.id = ANY($1::uuid[])
        ORDER BY f.external_id
      `, [fixtureIds, JSON.stringify(markets)]);
      const incomplete = rows.filter(({ missingMarkets }) => missingMarkets.length);
      return { complete: rows.length - incomplete.length, incomplete };
    },

    async save(provider, fixture, capture) {
      // The row lock from the upsert lets concurrent captures resolve the same fixture ID.
      const { prices } = await saveCapture(fixture, capture, `
        INSERT INTO odds_collector.fixture (provider, external_id) VALUES ($14, $15)
        ON CONFLICT (provider, external_id) DO UPDATE SET external_id = EXCLUDED.external_id
        RETURNING id
      `, [provider, fixture.externalId]);
      return prices;
    },

    async saveOddsHistoryHandicap(fixture, [homeTeam, awayTeam]) {
      const capture = { kind: 'archive', key: `odds-history:ah-zero:${fixture.externalId}` };
      return saveCapture(fixture, capture, `
        SELECT DISTINCT c.fixture_id AS id
        FROM odds_collector.fixture_capture c
        JOIN odds_collector.fixture f ON f.id = c.fixture_id
        JOIN LATERAL (
          SELECT competition, fixture_date, kickoff_at, home_team, away_team, home_goals, away_goals
          FROM odds_collector.fixture_capture
          WHERE fixture_id = c.fixture_id AND (
            capture_kind = 'refresh' OR capture_key = 'archive:' || to_char(fixture_date, 'YYYY-MM-DD')
          )
          ORDER BY received_at DESC, id DESC
          LIMIT 1
        ) latest ON true
        WHERE f.provider = 'primatips' AND c.capture_key = 'archive:' || to_char(c.fixture_date, 'YYYY-MM-DD')
          AND c.competition = $2 AND c.fixture_date = $3 AND c.kickoff_at = $4
          AND c.home_team = $14 AND c.away_team = $15
          AND c.home_goals = $7 AND c.away_goals = $8
          AND ROW(latest.competition, latest.fixture_date, latest.kickoff_at, latest.home_team,
                  latest.away_team, latest.home_goals, latest.away_goals)
            = ROW(c.competition, c.fixture_date, c.kickoff_at, c.home_team, c.away_team,
                  c.home_goals, c.away_goals)
        LIMIT 2
      `, [homeTeam, awayTeam]);
    },
  };

  async function saveCapture(fixture, capture, fixtureQuery, fixtureParams) {
    const observedAtParameter = 14 + fixtureParams.length;
    const { rows: [result] } = await pool.query(
      `
      WITH fixture AS (${fixtureQuery}), capture AS (
        INSERT INTO odds_collector.fixture_capture (
          fixture_id, source_url, competition, fixture_date, kickoff_at, home_team, away_team,
          home_goals, away_goals, bookmaker, quote_phase, capture_kind, capture_key, provider_observed_at
        )
        SELECT id, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $${observedAtParameter} FROM fixture
        WHERE (SELECT count(*) FROM fixture) = 1
        ON CONFLICT (fixture_id, capture_key) DO NOTHING
        RETURNING id
      ), written AS (
        INSERT INTO odds_collector.odds (capture_id, market, line, selection, price)
        SELECT capture.id, quote.market, quote.line, quote.selection, quote.price
        FROM capture CROSS JOIN jsonb_to_recordset($13::jsonb)
          AS quote(market text, line text, selection text, price numeric(9,4))
        RETURNING 1
      )
      SELECT (SELECT count(*) FROM fixture) = 1 AS matched,
             (SELECT count(*)::int FROM written) AS prices
      `,
      [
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
        ...fixtureParams,
        fixture.providerObservedAt ?? null,
      ],
    );
    return result;
  }
}
