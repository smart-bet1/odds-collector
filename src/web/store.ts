import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';
import type { LocalHandicap } from './local-handicap.ts';
import type { ArchiveFixture, ArchiveOffer, Capture, FixtureCapture, UpcomingFixture, UpcomingOffer, WebFixture } from './types.ts';

const primaryCapture = `(
  c.capture_key LIKE 'refresh:%' OR c.capture_key = 'archive:' || to_char(c.fixture_date, 'YYYY-MM-DD')
)`;

export async function prepareWebSchema(pool: Pool) {
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT pg_advisory_xact_lock(hashtext('odds_collector_schema'))");
    const {
      rows: [existing],
    } = await db.query<{ data: string | null; jobs: string | null }>(`
      SELECT to_regnamespace('odds_collector') AS data, to_regnamespace('odds_collector_jobs') AS jobs
    `);
    if (!existing) throw new Error('Could not inspect collector schemas');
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

export function createWebStore(pool: Pool) {
  return {
    async completedArchiveDays(provider: string, start: string, end: string) {
      const { rows } = await pool.query<{ date: string }>(
        `
        SELECT to_char(fixture_date, 'YYYY-MM-DD') AS date
        FROM odds_collector.archive_day
        WHERE provider = $1 AND fixture_date >= $2 AND fixture_date < $3
      `,
        [provider, start, end],
      );
      return rows.map(({ date }) => date);
    },

    async archiveDayComplete(provider: string, date: string) {
      const { rowCount } = await pool.query(
        `
        SELECT 1 FROM odds_collector.archive_day WHERE provider = $1 AND fixture_date = $2
      `,
        [provider, date],
      );
      return (rowCount ?? 0) > 0;
    },

    async completeArchiveDay(provider: string, date: string, fixtures: number) {
      await pool.query(
        `
        INSERT INTO odds_collector.archive_day (provider, fixture_date, fixtures)
        VALUES ($1, $2, $3) ON CONFLICT (provider, fixture_date) DO NOTHING
      `,
        [provider, date, fixtures],
      );
    },

    async oddsHistoryDates(start: string, end: string, settledBefore: string) {
      const { rows } = await pool.query<{ date: string }>(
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

    async save(provider: string, fixture: WebFixture, capture: Capture) {
      // The row lock from the upsert lets concurrent captures resolve the same fixture ID.
      const { prices } = await saveCapture(fixture, capture, `
        INSERT INTO odds_collector.fixture (provider, external_id) VALUES ($14, $15)
        ON CONFLICT (provider, external_id) DO UPDATE SET external_id = EXCLUDED.external_id
        RETURNING id
      `, [provider, fixture.externalId]);
      return prices;
    },

    async upcomingPrimaTips() {
      const { rows } = await pool.query<UpcomingFixture>(`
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

    async saveUpcomingHandicap(offer: UpcomingOffer, fixture: UpcomingFixture, capture: Capture) {
      const { prices } = await saveCapture(
        { ...fixture, sourceUrl: offer.sourceUrl, bookmaker: offer.bookmaker ?? null, quotes: offer.quotes },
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

    async saveOddsHistoryHandicap(fixture: WebFixture, [homeTeam, awayTeam]: [string, string]) {
      const capture: Capture = { kind: 'archive', key: `odds-history:ah-zero:${fixture.externalId}` };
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
    async primaryArchive(start: string, end: string) {
      const { rows } = await pool.query<ArchiveFixture>(`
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
        CROSS JOIN LATERAL (
          SELECT competition, fixture_date, kickoff_at, home_team, away_team, home_goals, away_goals
          FROM odds_collector.fixture_capture c
          WHERE c.fixture_id = f.id AND ${primaryCapture}
          ORDER BY c.received_at DESC, c.id DESC
          LIMIT 1
        ) latest
        WHERE f.provider = 'primatips'
          AND latest.competition IN ('premier-league-england', '2-bundesliga-germany')
          AND latest.kickoff_at < CURRENT_TIMESTAMP
          AND (latest.kickoff_at AT TIME ZONE 'UTC')::date BETWEEN $1::date AND $2::date
          AND latest.home_goals IS NOT NULL AND latest.away_goals IS NOT NULL
      `, [start, end]);
      return rows;
    },

    async saveLocalHandicap(offers: LocalHandicap[], apply: boolean) {
      const insert = apply ? `
        INSERT INTO odds_collector.fixture_capture (
          fixture_id, source_url, competition, fixture_date, kickoff_at, home_team, away_team,
          home_goals, away_goals, bookmaker, quote_phase, capture_kind, capture_key
        )
        SELECT fixture_id, source_url, competition, fixture_date, kickoff_at, home, away,
          home_goals, away_goals, bookmaker, quote_phase, 'archive', capture_key
        FROM matched
        ON CONFLICT (fixture_id, capture_key) DO NOTHING
        RETURNING id, fixture_id, capture_key
      ` : 'SELECT NULL::bigint AS id, NULL::uuid AS fixture_id, NULL::text AS capture_key WHERE false';
      const write = apply ? `
        INSERT INTO odds_collector.odds (capture_id, market, line, selection, price)
        SELECT inserted.id, 'asian_handicap', '0', quote.selection, quote.price
        FROM inserted JOIN matched USING (fixture_id, capture_key)
        CROSS JOIN LATERAL (VALUES ('home', matched.home_price), ('away', matched.away_price)) quote(selection, price)
        RETURNING 1
      ` : 'SELECT 1 WHERE false';
      const { rows: [report] } = await pool.query<{
        matched: number; already_staged: number; prices_written: number; unmatched: string[];
      }>(`
        WITH candidates AS (
          SELECT * FROM jsonb_to_recordset($1::jsonb) AS candidate(
            collector_fixture_id uuid, competition text, kickoff_utc timestamptz, home text, away text,
            home_goals int, away_goals int, source_url text, bookmaker text, capture_key text,
            quote_phase text, home_price numeric(9,4), away_price numeric(9,4)
          )
        ), matched AS (
          SELECT f.id AS fixture_id, latest.fixture_date, latest.kickoff_at, candidate.*
          FROM candidates candidate JOIN odds_collector.fixture f
            ON f.id = candidate.collector_fixture_id AND f.provider = 'primatips'
          CROSS JOIN LATERAL (
            SELECT * FROM odds_collector.fixture_capture c
            WHERE c.fixture_id = f.id AND ${primaryCapture}
              AND c.source_url ~ '^https?://(www[.])?primatips[.]com/'
            ORDER BY c.received_at DESC, c.id DESC
            LIMIT 1
          ) latest
          WHERE latest.kickoff_at < CURRENT_TIMESTAMP
            AND ROW(latest.competition, latest.kickoff_at, latest.home_team, latest.away_team,
                    latest.home_goals, latest.away_goals)
              = ROW(candidate.competition, candidate.kickoff_utc, candidate.home, candidate.away,
                    candidate.home_goals, candidate.away_goals)
        ), inserted AS (${insert}), written AS (${write})
        SELECT (SELECT count(*)::int FROM matched) AS matched,
               (SELECT count(*)::int FROM matched JOIN odds_collector.fixture_capture USING (fixture_id, capture_key))
                 AS already_staged,
               (SELECT count(*)::int FROM written) AS prices_written,
               ARRAY(SELECT collector_fixture_id FROM candidates EXCEPT SELECT fixture_id FROM matched) AS unmatched
      `, [JSON.stringify(offers)]);
      if (!report) throw new Error('Local handicap query returned no result');
      return report;
    },

    async saveAsianHandicapArchive(offer: ArchiveOffer, primary: ArchiveFixture) {
      const fixture: FixtureCapture = {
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
      let key = `asian-odds-portal:closing:${offer.externalId}`;
      if (offer.quotes.length === 2 && offer.quotes.every(({ line }) => line === '0')) {
        const { rows: [previous] } = await pool.query<{ has_zero_pair: boolean }>(`
          SELECT EXISTS (
            SELECT FROM odds_collector.fixture_capture c
            JOIN odds_collector.odds o ON o.capture_id = c.id
            WHERE c.fixture_id = $1 AND c.capture_key = $2 AND c.quote_phase = 'closing'
              AND ROW(c.kickoff_at, c.home_goals, c.away_goals) = ROW($3::timestamptz, $4::int, $5::int)
              AND ROW(c.competition, c.home_team, c.away_team) = ROW($6::text, $7::text, $8::text)
              AND o.market = 'asian_handicap' AND o.line = '0' AND o.selection IN ('home', 'away')
            GROUP BY c.id HAVING count(*) = 2
          ) AS has_zero_pair
        `, [primary.fixtureId, key, primary.kickoffAt, primary.homeGoals, primary.awayGoals,
          primary.competition, primary.homeTeam, primary.awayTeam]);
        if (!previous?.has_zero_pair) {
          const identity = [primary.competition, primary.homeTeam, primary.awayTeam,
            primary.kickoffAt, primary.homeGoals, primary.awayGoals];
          key += `:zero:${JSON.stringify(identity)}`;
        }
      }
      return saveCapture(fixture, { kind: 'archive', key }, `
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
  };

  async function saveCapture(fixture: FixtureCapture, capture: Capture, fixtureQuery: string, fixtureParams: string[]) {
    const { rows: [result] } = await pool.query<{ matched: boolean; prices: number }>(
      `
      WITH fixture AS (${fixtureQuery}), capture AS (
        INSERT INTO odds_collector.fixture_capture (
          fixture_id, source_url, competition, fixture_date, kickoff_at, home_team, away_team,
          home_goals, away_goals, bookmaker, quote_phase, capture_kind, capture_key
        )
        SELECT id, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12 FROM fixture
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
      ],
    );
    if (!result) throw new Error('Capture query returned no result');
    return result;
  }
}
