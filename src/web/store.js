import { readFile } from 'node:fs/promises';

const primaryCapture = `(
  c.capture_key LIKE 'refresh:%' OR c.capture_key = 'archive:' || to_char(c.fixture_date, 'YYYY-MM-DD')
)`;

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
  CROSS JOIN LATERAL (
    SELECT c.*
    FROM odds_collector.fixture_capture c
    WHERE c.fixture_id = f.id AND ${primaryCapture}
    ORDER BY c.received_at DESC, c.id DESC
    LIMIT 1
  ) latest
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

    async save(provider, fixture, capture) {
      // The row lock from the upsert lets concurrent captures resolve the same fixture ID.
      const { prices } = await saveCapture(fixture, capture, `
        INSERT INTO odds_collector.fixture (provider, external_id) VALUES ($14, $15)
        ON CONFLICT (provider, external_id) DO UPDATE SET external_id = EXCLUDED.external_id
        RETURNING id
      `, [provider, fixture.externalId]);
      return prices;
    },

    async upcomingPrimaTips() {
      const { rows } = await pool.query(`
        SELECT candidate.fixture_id AS "fixtureId", latest.competition,
               to_char(latest.fixture_date, 'YYYY-MM-DD') AS "fixtureDate",
               latest.kickoff_at AS "kickoffAt",
               latest.home_team AS "homeTeam", latest.away_team AS "awayTeam",
               (
                 SELECT count(*) = 7 FROM odds_collector.odds
                 WHERE capture_id = latest.id AND price > 1 AND (
                   (market = '1x2' AND line = '' AND selection IN ('home', 'draw', 'away'))
                   OR (market = 'totals' AND line = '2.5' AND selection IN ('over', 'under'))
                   OR (market = 'btts' AND line = '' AND selection IN ('yes', 'no'))
                 )
               ) AS "hasCoreMarkets"
        FROM (
          SELECT DISTINCT c.fixture_id
          FROM odds_collector.fixture_capture c
          JOIN odds_collector.fixture f ON f.id = c.fixture_id
          WHERE f.provider = 'primatips' AND c.capture_key LIKE 'refresh:%'
            AND c.competition IN ('premier-league-england', '2-bundesliga-germany')
            AND c.fixture_date BETWEEN (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date
                                   AND (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date + 7
        ) candidate
        CROSS JOIN LATERAL (
          SELECT id, kickoff_at, competition, fixture_date, home_team, away_team, home_goals, away_goals
          FROM odds_collector.fixture_capture c
          WHERE c.fixture_id = candidate.fixture_id
            AND (c.capture_key LIKE 'refresh:%' OR c.capture_key LIKE 'archive:%')
          ORDER BY c.received_at DESC, c.id DESC
          LIMIT 1
        ) latest
        WHERE latest.kickoff_at > CURRENT_TIMESTAMP
          AND latest.home_goals IS NULL AND latest.away_goals IS NULL
      `);
      return rows;
    },

    async saveUpcomingHandicap(offer, fixture, capture) {
      const { prices } = await saveCapture(
        { ...fixture, sourceUrl: offer.sourceUrl, bookmaker: offer.bookmaker, quotes: offer.quotes },
        capture,
        `
          SELECT latest.fixture_id AS id
          FROM (
            SELECT c.fixture_id, c.competition, c.fixture_date, c.kickoff_at, c.home_team,
                   c.away_team, c.home_goals, c.away_goals
            FROM odds_collector.fixture_capture c
            JOIN odds_collector.fixture f ON f.id = c.fixture_id
            WHERE f.id = $14 AND f.provider = 'primatips'
              AND (c.capture_key LIKE 'refresh:%' OR c.capture_key LIKE 'archive:%')
            ORDER BY c.received_at DESC, c.id DESC
            LIMIT 1
          ) latest
          WHERE ROW(latest.competition, latest.fixture_date, latest.kickoff_at,
                    latest.home_team, latest.away_team) = ROW($2, $3, $4, $5, $6)
            AND latest.home_goals IS NULL AND latest.away_goals IS NULL
        `,
        [fixture.fixtureId],
      );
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
    async primaryArchive(start, end) {
      const { rows } = await pool.query(`
        SELECT f.id AS "fixtureId", latest.competition,
               to_char(latest.fixture_date, 'YYYY-MM-DD') AS "fixtureDate",
               latest.kickoff_at AS "kickoffAt",
               latest.home_team AS "homeTeam", latest.away_team AS "awayTeam",
               latest.home_goals AS "homeGoals", latest.away_goals AS "awayGoals",
               ARRAY(
                 SELECT DISTINCT o.market
                 FROM odds_collector.fixture_capture c
                 JOIN odds_collector.odds o ON o.capture_id = c.id
                 WHERE c.fixture_id = f.id AND c.competition = latest.competition
                   AND c.kickoff_at = latest.kickoff_at AND o.price >= 1.01
                   AND (c.capture_key NOT LIKE 'refresh:%' OR c.received_at < c.kickoff_at)
                   AND (
                     (o.market = '1x2' AND o.line = '' AND o.selection IN ('home', 'draw', 'away'))
                     OR (o.market = 'totals' AND o.line = '2.5' AND o.selection IN ('over', 'under'))
                     OR (o.market = 'btts' AND o.line = '' AND o.selection IN ('yes', 'no'))
                   )
                 GROUP BY c.id, o.market
                 HAVING count(*) = CASE WHEN o.market = '1x2' THEN 3 ELSE 2 END
               ) AS "coreMarkets"
        FROM odds_collector.fixture f
        ${latestPrimaTipsCapture}
        WHERE f.provider = 'primatips'
          AND latest.competition IN ('premier-league-england', '2-bundesliga-germany')
          AND latest.kickoff_at < CURRENT_TIMESTAMP
          AND (latest.kickoff_at AT TIME ZONE 'UTC')::date BETWEEN $1::date AND $2::date
          AND latest.home_goals IS NOT NULL AND latest.away_goals IS NOT NULL
      `, [start, end]);
      return rows;
    },

    async saveAsianHandicapArchive(offer, primary) {
      const fixture = {
        sourceUrl: offer.sourceUrl,
        competition: primary.competition,
        fixtureDate: primary.fixtureDate,
        kickoffAt: primary.kickoffAt,
        homeTeam: primary.homeTeam,
        awayTeam: primary.awayTeam,
        score: { home: primary.homeGoals, away: primary.awayGoals },
        bookmaker: offer.bookmaker,
        quotePhase: 'closing',
        quotes: offer.quotes,
      };
      return saveCapture(fixture, { kind: 'archive', key: `asian-odds-portal:closing:${offer.externalId}` }, `
        SELECT latest.fixture_id AS id
        FROM (
          SELECT c.fixture_id, c.competition, c.fixture_date, c.kickoff_at,
                 c.home_team, c.away_team, c.home_goals, c.away_goals
          FROM odds_collector.fixture_capture c
          JOIN odds_collector.fixture f ON f.id = c.fixture_id
          WHERE f.id = $14 AND f.provider = 'primatips' AND ${primaryCapture}
          ORDER BY c.received_at DESC, c.id DESC
          LIMIT 1
        ) latest
        WHERE ROW(latest.competition, latest.fixture_date, latest.kickoff_at, latest.home_team,
                  latest.away_team, latest.home_goals, latest.away_goals)
            = ROW($2, $3, $4, $5, $6, $7, $8)
      `, [primary.fixtureId]);
    },

    async completedPrimaTipsFixtures(date) {
      const { rows } = await pool.query(`
        SELECT f.id AS "fixtureId", latest.competition,
               to_char(latest.fixture_date, 'YYYY-MM-DD') AS "fixtureDate",
               latest.kickoff_at AS "kickoffAt", latest.home_team AS "homeTeam", latest.away_team AS "awayTeam",
               latest.home_goals AS "homeGoals", latest.away_goals AS "awayGoals"
        FROM odds_collector.fixture f
        ${latestPrimaTipsCapture}
        WHERE f.provider = 'primatips'
          AND latest.kickoff_at < CURRENT_TIMESTAMP
          AND (latest.kickoff_at AT TIME ZONE 'UTC')::date = $1
          AND latest.home_goals IS NOT NULL AND latest.away_goals IS NOT NULL
      `, [date]);
      return rows;
    },

    async saveFootballCharts(candidate, fixture, { key, bookmaker, providerObservedAt, quotes }) {
      const { prices } = await saveCapture(
        { ...candidate, sourceUrl: fixture.sourceUrl, score: fixture.score,
          bookmaker, quotePhase: 'closing', providerObservedAt, quotes },
        { kind: 'archive', key },
        `
          SELECT f.id
          FROM odds_collector.fixture f
          ${latestPrimaTipsCapture}
          WHERE f.id = $14 AND f.provider = 'primatips'
            AND ROW(latest.competition, latest.fixture_date, latest.kickoff_at,
                    latest.home_team, latest.away_team, latest.home_goals, latest.away_goals)
              = ROW($2, $3, $4, $5, $6, $7, $8)
        `,
        [candidate.fixtureId],
      );
      return prices;
    },

    async requiredMarketCoverage(fixtureIds, markets) {
      const { rows } = await pool.query(`
        WITH definitions AS (
          SELECT market, line, outcomes
          FROM jsonb_to_recordset($2::jsonb) AS definition(market text, line text, outcomes text[])
        ), eligible AS (
          SELECT f.id AS fixture_id, latest.competition, latest.kickoff_at, latest.home_goals, latest.away_goals
          FROM odds_collector.fixture f
          ${latestPrimaTipsCapture}
          WHERE f.id = ANY($1::uuid[]) AND f.provider = 'primatips'
        ), complete AS (
          SELECT c.fixture_id, d.market
          FROM eligible f
          JOIN odds_collector.fixture_capture c ON c.fixture_id = f.fixture_id
            AND c.competition = f.competition AND c.kickoff_at = f.kickoff_at
          JOIN odds_collector.odds o ON o.capture_id = c.id
          JOIN definitions d ON d.market = o.market AND d.line = o.line
            AND o.selection = ANY(d.outcomes)
          WHERE o.price >= 1.01 AND (
            (c.capture_kind = 'archive' AND c.home_goals = f.home_goals AND c.away_goals = f.away_goals)
            OR (c.capture_kind = 'refresh' AND c.received_at < c.kickoff_at)
          )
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
          AND ($11::text <> 'refresh'
            OR ($4::timestamptz > CURRENT_TIMESTAMP AND $7::integer IS NULL AND $8::integer IS NULL)
            OR ($4::timestamptz < CURRENT_TIMESTAMP AND $7::integer IS NOT NULL
              AND $8::integer IS NOT NULL AND $13::jsonb = '[]'))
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
