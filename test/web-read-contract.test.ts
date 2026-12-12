import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { transferCanonicalStorage } from '../src/web/canonical-storage.ts';
import { writeCanonicalCaptures } from '../src/web/canonical-writer.ts';
import { prepareWebSchema } from '../src/web/store.ts';

const connectionString = process.env.ODDS_TEST_DATABASE_URL;
const run = randomUUID().replaceAll('-', '');
const owner = `collector_owner_${run}`;
const reader = `collector_reader_${run}`;
const group = `collector_group_${run}`;
const ownerRole = pg.escapeIdentifier(owner);
const readerRole = pg.escapeIdentifier(reader);
const groupRole = pg.escapeIdentifier(group);
const fixtureId = 'c0dd8c17-5254-4823-beab-8c30f58b458e';
const rawFixtureId = '07496fc4-677c-4066-b2f6-818f0300850b';

test('publishes canonical data to a read-only role and keeps it visible after schema transfer', {
  skip: !connectionString,
}, async () => {
  const { publishReadContract } = await import('../src/web/read-contract.ts');
  const admin = new pg.Client({ connectionString });
  const database = pg.escapeIdentifier(`collector_contract_${run}`);
  const testUrl = new URL(connectionString);
  testUrl.pathname = `/collector_contract_${run}`;
  const db = new pg.Client({ connectionString: testUrl.href });
  const pool = new pg.Pool({ connectionString: testUrl.href, options: `-c role=${owner}` });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${database}`);
  await db.connect();
  try {
    await db.query(`
      CREATE ROLE ${ownerRole};
      CREATE ROLE ${readerRole};
      CREATE ROLE ${groupRole};
      CREATE SCHEMA odds_data AUTHORIZATION ${ownerRole};
      CREATE SCHEMA odds_collector AUTHORIZATION ${ownerRole};
      CREATE SCHEMA odds_collector_jobs AUTHORIZATION ${ownerRole};

      CREATE TABLE public.championship (id uuid PRIMARY KEY, name text, created_at timestamptz DEFAULT now());
      CREATE TABLE public.team (LIKE public.championship INCLUDING ALL);
      CREATE TABLE public.championship_alias (
        source text, source_name text, championship_id uuid REFERENCES public.championship(id),
        PRIMARY KEY (source, source_name)
      );
      CREATE TABLE public.team_alias (
        source text, source_name text, team_id uuid REFERENCES public.team(id), PRIMARY KEY (source, source_name)
      );
      CREATE TABLE public.fixture (
        id uuid PRIMARY KEY, championship_id uuid REFERENCES public.championship(id),
        home_team_id uuid REFERENCES public.team(id), away_team_id uuid REFERENCES public.team(id),
        kickoff_at timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz NOT NULL
      );
      CREATE TABLE public.fixture_ref (
        source text, external_id text, fixture_id uuid REFERENCES public.fixture(id),
        PRIMARY KEY (source, external_id)
      );
      CREATE TABLE public.fixture_result (
        id bigserial PRIMARY KEY, fixture_id uuid REFERENCES public.fixture(id),
        home_goals int, away_goals int, source text,
        source_record text UNIQUE, source_url text, received_at timestamptz, available_at timestamptz,
        imported_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.odds_price (
        id bigserial PRIMARY KEY, fixture_id uuid REFERENCES public.fixture(id),
        market text, line text, outcome text, price numeric(9,4),
        source text, bookmaker text, source_record text, source_url text, received_at timestamptz,
        available_at timestamptz, imported_at timestamptz DEFAULT now(),
        UNIQUE (source_record, market, line, outcome),
        CONSTRAINT odds_price_source_check CHECK (source IN ('primatips', 'odds_history'))
      );
      CREATE TABLE public.collected_capture_import (
        capture_id bigint PRIMARY KEY, outcome text, reason text, retryable boolean, issues jsonb,
        imported_at timestamptz DEFAULT now()
      );
      CREATE FUNCTION public.odds_price_set_available_at() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RETURN NEW; END $$;
      CREATE FUNCTION public.fixture_result_set_available_at() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RETURN NEW; END $$;
      CREATE FUNCTION public.fixture_recompute_available_at() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RETURN NULL; END $$;
      CREATE TRIGGER odds_price_available_at BEFORE INSERT OR UPDATE ON public.odds_price
      FOR EACH ROW EXECUTE FUNCTION public.odds_price_set_available_at();
      CREATE TRIGGER fixture_result_available_at BEFORE INSERT OR UPDATE ON public.fixture_result
      FOR EACH ROW EXECUTE FUNCTION public.fixture_result_set_available_at();
      CREATE TRIGGER fixture_kickoff_moved AFTER UPDATE OF kickoff_at ON public.fixture
      FOR EACH ROW WHEN (OLD.kickoff_at IS DISTINCT FROM NEW.kickoff_at)
      EXECUTE FUNCTION public.fixture_recompute_available_at();

      INSERT INTO public.championship (id, name) VALUES ('f900d280-35ba-4cf4-b412-b9fa39351801', 'League');
      INSERT INTO public.team (id, name) VALUES
        ('9261de42-8666-498d-ac8f-b5e5ce566b36', 'Home'),
        ('facec033-5f63-41e9-9533-3017a80d6fc0', 'Away');
      INSERT INTO public.championship_alias VALUES
        ('primatips', 'premier-league-england', 'f900d280-35ba-4cf4-b412-b9fa39351801');
      INSERT INTO public.team_alias VALUES
        ('primatips', 'Home', '9261de42-8666-498d-ac8f-b5e5ce566b36'),
        ('primatips', 'Away', 'facec033-5f63-41e9-9533-3017a80d6fc0');
    `);
    await db.query(
      `INSERT INTO public.fixture (id, championship_id, home_team_id, away_team_id, kickoff_at, updated_at)
       VALUES ($1, 'f900d280-35ba-4cf4-b412-b9fa39351801', '9261de42-8666-498d-ac8f-b5e5ce566b36',
               'facec033-5f63-41e9-9533-3017a80d6fc0', '2026-12-06T12:30Z', '2026-12-06T12:20Z')`,
      [fixtureId],
    );
    await db.query(
      `INSERT INTO public.odds_price VALUES
       (8, $1, 'asian_handicap', '0', 'home', 1.975, 'odds_history', 'pinnacle',
        'odds_collector:capture:9', 'https://oddshistory.io/game', '2026-12-10T00:00Z',
        '2026-12-06T12:30Z', '2026-12-10T00:10Z')`,
      [fixtureId],
    );
    await db.query(
      `INSERT INTO public.fixture_result VALUES
       (3, $1, 2, 1, 'primatips', 'odds_collector:capture:4', 'https://primatips.com/game',
        '2026-12-07T00:00Z', '2026-12-06T15:30Z', '2026-12-07T00:10Z')`,
      [fixtureId],
    );
    await db.query(`INSERT INTO public.collected_capture_import VALUES
      (9, 'imported', NULL, false, NULL, '2026-12-10T00:10Z')`);
    await db.query(
      'INSERT INTO public.fixture_ref VALUES ($1, $2, $3), ($4, $5, $3)',
      ['odds_collector', rawFixtureId, fixtureId, 'primatips', 'primary-1'],
    );
    await db.query(`
      SELECT setval('public.odds_price_id_seq', 8);
      SELECT setval('public.fixture_result_id_seq', 3);
    `);

    await publishReadContract(db, { owner, reader });
    const read = async (storage) => {
      await db.query(`SET ROLE ${readerRole}`);
      try {
        const { rows } = await db.query(`
          SELECT f.id, c.name AS league, t.name AS home, p.id AS price_id, p.price, p.bookmaker,
                 p.source, p.source_priority, p.received_at, p.available_at, r.id AS result_id,
                 r.home_goals, r.away_goals, i.outcome
          FROM odds_read_v1.fixture f
          JOIN odds_read_v1.championship c ON c.id = f.championship_id
          JOIN odds_read_v1.team t ON t.id = f.home_team_id
          JOIN odds_read_v1.odds_price p ON p.fixture_id = f.id
          JOIN odds_read_v1.fixture_result r ON r.fixture_id = f.id
          JOIN odds_read_v1.collected_capture_import i ON i.capture_id = 9
        `);
        assert.deepEqual(rows, [{
          id: fixtureId, league: 'League', home: 'Home', price_id: '8', price: '1.9750',
          bookmaker: 'pinnacle', source: 'odds_history', source_priority: 1,
          received_at: new Date('2026-12-10T00:00Z'), available_at: new Date('2026-12-06T12:30Z'),
          result_id: '3', home_goals: 2, away_goals: 1, outcome: 'imported',
        }]);
        await assert.rejects(db.query('UPDATE odds_read_v1.fixture SET kickoff_at = now()'), { code: '42501' });
        await assert.rejects(db.query('CREATE TABLE odds_read_v1.unauthorized (id int)'), { code: '42501' });
        await assert.rejects(db.query(`SELECT id FROM ${storage}.fixture`), { code: '42501' });
      } finally {
        await db.query('RESET ROLE');
      }
    };
    await read('public');
    const { rows: [{ current_user: legacyOwner }] } = await db.query('SELECT current_user');
    const handoff = { owner, reader, legacyOwner };
    await prepareWebSchema(pool);
    await db.query(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${readerRole};
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${readerRole};
      GRANT USAGE ON SCHEMA odds_collector TO ${readerRole};
      GRANT SELECT ON ALL TABLES IN SCHEMA odds_collector TO ${readerRole};
    `);
    await transferCanonicalStorage(db, { ...handoff, direction: 'to-collector' });
    await read('odds_data');
    await publishReadContract(db, { owner, reader });
    await read('odds_data');

    await db.query('INSERT INTO odds_collector.fixture VALUES ($1, $2, $3)', [rawFixtureId, 'primatips', 'primary-1']);
    await db.query(`SET ROLE ${readerRole}`);
    try {
      await assert.rejects(db.query('SELECT id FROM odds_collector.fixture'), { code: '42501' });
    } finally {
      await db.query('RESET ROLE');
    }
    const saveCapture = (id, url, phase, kickoff) => db.query(`
      INSERT INTO odds_collector.fixture_capture (
        id, fixture_id, source_url, competition, quote_phase, fixture_date, kickoff_at,
        home_team, away_team, capture_kind, capture_key, received_at
      ) VALUES ($1, $2, $3, 'premier-league-england', $4, '2026-12-06', $5,
                'Home', 'Away', 'archive', $1::bigint::text, '2026-12-09T00:00Z')
    `, [id, rawFixtureId, url, phase, kickoff]);
    await saveCapture(21, 'https://primatips.com/primary-1', null, '2026-12-06T12:45Z');
    await db.query('UPDATE odds_collector.fixture_capture SET home_goals = 3, away_goals = 2 WHERE id = 21');
    await saveCapture(22, 'https://unknown.example/odds', 'closing', '2026-12-06T12:45Z');
    assert.deepEqual(await writeCanonicalCaptures(pool), {
      fixtures: 0, prices: 0, results: 1, captures: 1, rejected: 1, dropped: 0,
    });
    const receipt = await db.query('SELECT outcome, retryable FROM odds_read_v1.collected_capture_import WHERE capture_id = 22');
    assert.deepEqual(receipt.rows, [{ outcome: 'rejected', retryable: true }]);

    const oddsSourceUrl = 'https://oddshistory.io/game  ';
    await saveCapture(20, oddsSourceUrl, 'closing', '2026-12-06T12:45Z');
    await db.query(`
      UPDATE odds_collector.fixture_capture SET bookmaker = 'pinnacle' WHERE id = 20;
      INSERT INTO odds_collector.odds VALUES
      (20, 'asian_handicap', '+0.00', 'home', 2.1000),
      (20, 'asian_handicap', '+0.00', 'away', 1.8000)
    `);
    assert.equal((await writeCanonicalCaptures(pool)).prices, 2);
    assert.equal((await writeCanonicalCaptures(pool)).prices, 0);
    const published = async () => (await db.query(`
      SELECT fixture_id, line, price, available_at, source, source_url, bookmaker, received_at
      FROM odds_read_v1.odds_price
      WHERE source_record = 'odds_collector:capture:20' ORDER BY outcome
    `)).rows;
    const afterWrite = await published();
    assert.deepEqual(afterWrite, ['1.8000', '2.1000'].map((price) => ({
      fixture_id: fixtureId, line: '0', price, available_at: new Date('2026-12-06T12:45Z'),
      source: 'odds_history', source_url: oddsSourceUrl, bookmaker: 'pinnacle',
      received_at: new Date('2026-12-09T00:00Z'),
    })));
    const results = async () => (await db.query(`
      SELECT id, fixture_id, home_goals, away_goals, available_at
      FROM odds_read_v1.fixture_result WHERE fixture_id = $1 ORDER BY id
    `, [fixtureId])).rows;
    const resultsAfterWrite = await results();
    assert.deepEqual(resultsAfterWrite, [[2, 1], [3, 2]].map(([home, away], index) => ({
      id: String(3 + index), fixture_id: fixtureId, home_goals: home, away_goals: away,
      available_at: new Date('2026-12-06T15:45Z'),
    })));

    const newRawFixture = '0248a022-f397-4248-909b-328d1d05e235';
    await db.query('INSERT INTO odds_collector.fixture VALUES ($1, $2, $3)', [newRawFixture, 'primatips', 'primary-2']);
    await db.query(`
      INSERT INTO odds_collector.fixture_capture (
        id, fixture_id, source_url, competition, fixture_date, kickoff_at, home_team, away_team,
        capture_kind, capture_key, received_at
      ) VALUES (23, $1, 'https://primatips.com/primary-2', 'premier-league-england', '2026-12-11',
        '2026-12-11T19:00Z', 'Another Home', 'Away', 'refresh', '23', '2026-12-11T18:00Z')
    `, [newRawFixture]);
    await db.query(`
      INSERT INTO odds_collector.odds VALUES
      (23, '1x2', '', 'home', 2.1500),
      (23, 'double_chance', '', 'home_or_away', 1.1500)
    `);
    const next = await writeCanonicalCaptures(pool);
    assert.deepEqual(next, { fixtures: 1, prices: 1, results: 0, captures: 1, rejected: 1, dropped: 1 });
    const upcoming = async () => (await db.query(`
      SELECT f.id, p.price, p.available_at
      FROM odds_read_v1.odds_price p JOIN odds_read_v1.fixture f ON f.id = p.fixture_id
      WHERE p.source_record = 'odds_collector:capture:23'
    `)).rows;
    const upcomingAfterWrite = await upcoming();
    assert.equal(upcomingAfterWrite.length, 1);
    assert.deepEqual(upcomingAfterWrite[0], {
      id: upcomingAfterWrite[0].id, price: '2.1500', available_at: new Date('2026-12-11T18:00Z'),
    });
    assert.notEqual(upcomingAfterWrite[0].id, fixtureId);

    await saveCapture(24, 'https://asianoddsportal.com/history/premier-league', 'closing', '2026-12-06T12:45Z');
    await saveCapture(30, 'https://asianoddsportal.com/history/premier-league', 'closing', '2026-12-06T12:45Z');
    await db.query(`
      UPDATE odds_collector.fixture_capture
      SET home_goals = CASE WHEN id = 24 THEN 3 ELSE 0 END, away_goals = 2,
          received_at = '2026-12-10T00:00Z' WHERE id IN (24,30);
      INSERT INTO odds_collector.fixture_capture (
        id, fixture_id, source_url, competition, fixture_date, kickoff_at, home_team, away_team,
        bookmaker, capture_kind, capture_key, received_at
      )
      SELECT offer.id, fixture_id, 'https://asianoddsportal.com/?day=week', competition, fixture_date,
             kickoff_at + offer.kickoff_offset, home_team, away_team, 'bet365', 'refresh',
             offer.id::text, received_at + offer.receipt_offset
      FROM odds_collector.fixture_capture
      CROSS JOIN (VALUES
        (25, interval '0', interval '0'), (26, interval '0', interval '0'),
        (27, interval '0', interval '0'), (28, interval '30 minutes', interval '0'),
        (29, interval '0', interval '2 hours')
      ) AS offer(id, kickoff_offset, receipt_offset)
      WHERE fixture_capture.id = 23;
      INSERT INTO odds_collector.odds VALUES
        (24, 'asian_handicap', '0', 'home', 2.1500), (24, 'asian_handicap', '0', 'away', 1.8000),
        (25, 'asian_handicap', '0', 'home', 2.2000), (25, 'asian_handicap', '0', 'away', 1.7500),
        (26, 'asian_handicap', '0', 'home', 2.2000),
        (27, 'asian_handicap', '-0.5', 'home', 2.2000), (27, 'asian_handicap', '-0.5', 'away', 1.7500),
        (28, 'asian_handicap', '0', 'home', 2.2000), (28, 'asian_handicap', '0', 'away', 1.7500),
        (29, 'asian_handicap', '0', 'home', 2.2000), (29, 'asian_handicap', '0', 'away', 1.7500),
        (30, 'asian_handicap', '0', 'home', 2.2000), (30, 'asian_handicap', '0', 'away', 1.7500);
    `);
    const portalPrices = async () => (await db.query(`
      SELECT fixture_id, outcome, line, price, bookmaker, available_at, source_priority
      FROM odds_read_v1.odds_price WHERE source = 'asian_odds_portal'
      ORDER BY source_record, outcome
    `)).rows;
    await writeCanonicalCaptures(pool);
    assert.deepEqual(await portalPrices(), []);
    await publishReadContract(db, { owner, reader, asianHandicapZero: true });
    await publishReadContract(db, { owner, reader, asianHandicapZero: true });
    const portalImport = await writeCanonicalCaptures(pool, undefined, { asianHandicapZero: true });
    assert.equal(portalImport.prices, 4);
    assert.equal(portalImport.results, 0);
    assert.equal((await writeCanonicalCaptures(pool, undefined, { asianHandicapZero: true })).prices, 0);
    await db.query(`SET ROLE ${readerRole}`);
    const portalAfterWrite = await portalPrices().finally(() => db.query('RESET ROLE'));
    assert.deepEqual(portalAfterWrite, [
      { fixture_id: fixtureId, outcome: 'away', price: '1.8000', bookmaker: null,
        available_at: new Date('2026-12-06T12:45Z'), line: '0', source_priority: 2 },
      { fixture_id: fixtureId, outcome: 'home', price: '2.1500', bookmaker: null,
        available_at: new Date('2026-12-06T12:45Z'), line: '0', source_priority: 2 },
      { fixture_id: upcomingAfterWrite[0].id, outcome: 'away', price: '1.7500', bookmaker: 'bet365',
        available_at: new Date('2026-12-11T18:00Z'), line: '0', source_priority: 2 },
      { fixture_id: upcomingAfterWrite[0].id, outcome: 'home', price: '2.2000', bookmaker: 'bet365',
        available_at: new Date('2026-12-11T18:00Z'), line: '0', source_priority: 2 },
    ]);

    const vigarchive = 'https://www.kaggle.com/datasets/archangel0x01/football-odds-movements-2018-2026';
    const footballCharts = 'https://www.football-charts.com/samples/fc-odds-archive-sample-germany2-2024-25.zip';
    await db.query(`
      INSERT INTO odds_collector.fixture VALUES ('6f4615ad-da09-4e16-9190-1c8621be0aa3', 'primatips', 'primary-3');
      INSERT INTO odds_collector.fixture_capture (
        id, fixture_id, source_url, competition, fixture_date, kickoff_at, home_team, away_team,
        home_goals, away_goals, capture_kind, capture_key, received_at
      ) SELECT 31, '6f4615ad-da09-4e16-9190-1c8621be0aa3', source_url, '2-bundesliga-germany',
        fixture_date, kickoff_at, home_team, away_team, home_goals, away_goals, capture_kind, 'archive:2026-12-06', received_at
      FROM odds_collector.fixture_capture WHERE id = 21
    `);
    const localCapture = async (id, primary, url, phase, observedAt = '2026-12-06T12:44:59Z') => {
      await db.query(`
        INSERT INTO odds_collector.fixture_capture (
          id, fixture_id, source_url, competition, fixture_date, kickoff_at, home_team, away_team,
          home_goals, away_goals, bookmaker, quote_phase, capture_kind, capture_key, received_at
        ) SELECT $1, fixture_id, $2, competition, fixture_date, kickoff_at, home_team, away_team,
          home_goals, away_goals, 'Pinnacle', $3, 'archive', $4, received_at
        FROM odds_collector.fixture_capture WHERE id = $5
      `, [id, url, phase, 'local-ah-zero:' + JSON.stringify([url, 'external', 'pinnacle', observedAt]), primary]);
      await db.query(`INSERT INTO odds_collector.odds VALUES
        ($1, 'asian_handicap', '0', 'home', 2.1500), ($1, 'asian_handicap', '0', 'away', 1.8000)
      `, [id]);
    };
    await localCapture(32, 21, vigarchive, null);
    await localCapture(33, 31, footballCharts, 'closing');
    await localCapture(34, 21, vigarchive, null, '2026-12-06T12:45:00Z');
    await localCapture(35, 21, vigarchive, null, '2026-12-06T12:44:00Z');
    await db.query("DELETE FROM odds_collector.odds WHERE capture_id = 35 AND selection = 'away'");
    const localPrices = async () => (await db.query(`
      SELECT source, source_priority, line, count(*)::int AS prices, min(available_at) AS available_at
      FROM odds_read_v1.odds_price WHERE source IN ('vigarchive', 'football_charts')
      GROUP BY source, source_priority, line ORDER BY source_priority
    `)).rows;
    assert.equal((await writeCanonicalCaptures(pool)).prices, 0);
    assert.deepEqual(await localPrices(), []);
    await publishReadContract(db, { owner, reader, localHandicapZero: true });
    const archiveImport = await writeCanonicalCaptures(pool, undefined, { localHandicapZero: true });
    assert.equal(archiveImport.prices, 4);
    assert.equal(archiveImport.results, 0);
    assert.equal((await writeCanonicalCaptures(pool, undefined, { localHandicapZero: true })).prices, 0);
    await publishReadContract(db, { owner, reader, asianHandicapZero: true });
    await db.query(`SET ROLE ${readerRole}`);
    const localAfterWrite = await localPrices().finally(() => db.query('RESET ROLE'));
    assert.deepEqual(localAfterWrite, [
      { source: 'football_charts', source_priority: 3, line: '0', prices: 2, available_at: new Date('2026-12-06T12:45Z') },
      { source: 'vigarchive', source_priority: 4, line: '0', prices: 2, available_at: new Date('2026-12-06T12:45Z') },
    ]);

    await db.query(`GRANT UPDATE (kickoff_at) ON odds_read_v1.fixture TO ${groupRole}`);
    await db.query(`GRANT ${groupRole} TO ${readerRole}`);
    await assert.rejects(publishReadContract(db, { owner, reader }), /inherits write access/);
    await db.query(`REVOKE ${groupRole} FROM ${readerRole}`);
    await transferCanonicalStorage(db, { ...handoff, direction: 'to-smartbet' });
    assert.deepEqual(await portalPrices(), portalAfterWrite);
    assert.deepEqual(await localPrices(), localAfterWrite);
    assert.deepEqual(await published(), afterWrite);
    assert.deepEqual(await upcoming(), upcomingAfterWrite);
    assert.deepEqual(await results(), resultsAfterWrite);
    await db.query(`SET ROLE ${readerRole}`);
    try {
      await db.query('SELECT id FROM odds_collector.fixture');
      await db.query(`
        UPDATE public.fixture SET kickoff_at = '2026-12-06T13:00Z' WHERE id = $1
      `, [fixtureId]);
    } finally {
      await db.query('RESET ROLE');
    }
    assert.deepEqual((await published()).map(({ available_at }) => available_at),
      [new Date('2026-12-06T13:00Z'), new Date('2026-12-06T13:00Z')]);
  } finally {
    await pool.end();
    await db.end();
    await admin.query(`DROP DATABASE ${database}`);
    await admin.query(`DROP ROLE ${groupRole}, ${readerRole}, ${ownerRole}`);
    await admin.end();
  }
});
