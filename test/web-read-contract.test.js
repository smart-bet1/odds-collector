import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';

const connectionString = process.env.ODDS_TEST_DATABASE_URL;
const run = randomUUID().replaceAll('-', '');
const owner = `collector_owner_${run}`;
const reader = `collector_reader_${run}`;
const group = `collector_group_${run}`;
const ownerRole = pg.escapeIdentifier(owner);
const readerRole = pg.escapeIdentifier(reader);
const groupRole = pg.escapeIdentifier(group);
const fixtureId = 'c0dd8c17-5254-4823-beab-8c30f58b458e';

test('publishes canonical data to a read-only role and keeps it visible after schema transfer', {
  skip: !connectionString,
}, async () => {
  const { publishReadContract } = await import('../src/web/read-contract.js');
  const db = new pg.Client({ connectionString });
  await db.connect();
  try {
    await db.query(`
      CREATE ROLE ${ownerRole};
      CREATE ROLE ${readerRole};
      CREATE ROLE ${groupRole};
      CREATE SCHEMA odds_data AUTHORIZATION ${ownerRole};

      CREATE TABLE public.championship (id uuid, name text, created_at timestamptz);
      CREATE TABLE public.team (LIKE public.championship);
      CREATE TABLE public.fixture (
        id uuid, championship_id uuid, home_team_id uuid, away_team_id uuid,
        kickoff_at timestamptz, created_at timestamptz, updated_at timestamptz
      );
      CREATE TABLE public.fixture_result (
        id bigint, fixture_id uuid, home_goals int, away_goals int, source text,
        source_record text, source_url text, received_at timestamptz, available_at timestamptz,
        imported_at timestamptz
      );
      CREATE TABLE public.odds_price (
        id bigint, fixture_id uuid, market text, line text, outcome text, price numeric(9,4),
        source text, bookmaker text, source_record text, source_url text, received_at timestamptz,
        available_at timestamptz, imported_at timestamptz
      );
      CREATE TABLE public.collected_capture_import (
        capture_id bigint, outcome text, reason text, retryable boolean, issues jsonb,
        imported_at timestamptz
      );

      INSERT INTO public.championship (id, name) VALUES ('f900d280-35ba-4cf4-b412-b9fa39351801', 'League');
      INSERT INTO public.team (id, name) VALUES
        ('9261de42-8666-498d-ac8f-b5e5ce566b36', 'Home'),
        ('facec033-5f63-41e9-9533-3017a80d6fc0', 'Away');
    `);
    await db.query(
      `INSERT INTO public.fixture (id, championship_id, home_team_id, away_team_id, kickoff_at)
       VALUES ($1, 'f900d280-35ba-4cf4-b412-b9fa39351801', '9261de42-8666-498d-ac8f-b5e5ce566b36',
               'facec033-5f63-41e9-9533-3017a80d6fc0', '2026-12-06T12:30Z')`,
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
    for (const table of [
      'championship', 'team', 'fixture', 'fixture_result', 'odds_price', 'collected_capture_import',
    ]) {
      const identifier = pg.escapeIdentifier(table);
      await db.query(`ALTER TABLE public.${identifier} SET SCHEMA odds_data`);
      await db.query(`ALTER TABLE odds_data.${identifier} OWNER TO ${ownerRole}`);
    }
    await read('odds_data');
    await publishReadContract(db, { owner, reader });
    await read('odds_data');

    await db.query(`GRANT UPDATE (kickoff_at) ON odds_read_v1.fixture TO ${groupRole}`);
    await db.query(`GRANT ${groupRole} TO ${readerRole}`);
    await assert.rejects(publishReadContract(db, { owner, reader }), /inherits write access/);
  } finally {
    await db.end();
  }
});
