import pg from 'pg';
import type { ClientBase } from 'pg';
import type { HandicapSources } from './canonical-captures.ts';

const contract = 'odds_read_v1';
const sourcePriority = `CASE source WHEN 'primatips' THEN 0 WHEN 'odds_history' THEN 1
  WHEN 'asian_odds_portal' THEN 2 WHEN 'football_charts' THEN 3 WHEN 'vigarchive' THEN 4 END AS source_priority`;
const views = {
  championship: 'id, name, created_at',
  team: 'id, name, created_at',
  fixture: 'id, championship_id, home_team_id, away_team_id, kickoff_at, created_at, updated_at',
  fixture_result: `id, fixture_id, home_goals, away_goals, source, source_record, source_url,
    received_at, available_at, imported_at, ${sourcePriority}`,
  odds_price: `id, fixture_id, market, line, outcome, price, source, bookmaker, source_record,
    source_url, received_at, available_at, imported_at, ${sourcePriority}`,
  collected_capture_import: 'capture_id, outcome, reason, retryable, issues, imported_at',
};

export async function publishReadContract(db: ClientBase, { owner, reader, asianHandicapZero = false, localHandicapZero = false }:
  { owner: string; reader: string } & HandicapSources) {
  const ownerRole = pg.escapeIdentifier(owner);
  const readerRole = pg.escapeIdentifier(reader);
  await db.query('BEGIN');
  try {
    if (asianHandicapZero || localHandicapZero) await db.query("SET LOCAL lock_timeout = '10s'");
    await db.query("SELECT pg_advisory_xact_lock(hashtext('odds_read_v1'))");
    const { rows: [roles] } = await db.query<{ valid: boolean }>(`
      SELECT NOT writer.rolsuper AND NOT consumer.rolsuper
             AND writer.oid <> consumer.oid
             AND NOT pg_has_role(consumer.oid, writer.oid, 'MEMBER') AS valid
      FROM pg_roles writer CROSS JOIN pg_roles consumer
      WHERE writer.rolname = $1 AND consumer.rolname = $2
    `, [owner, reader]);
    if (!roles?.valid) throw new Error('Use distinct non-superuser owner and reader roles');

    const { rows: [storage] } = await db.query<{ schema: 'odds_data' | 'public' }>(`
      SELECT CASE WHEN to_regclass('odds_data.fixture') IS NOT NULL
                  THEN 'odds_data' ELSE 'public' END AS schema
    `);
    if (!storage) throw new Error('Could not locate canonical storage');
    if (asianHandicapZero || localHandicapZero) {
      if (storage.schema !== 'odds_data') throw new Error('Transfer canonical storage before adding handicap zero sources');
      const { rows: [existing] } = await db.query<{ definition: string }>(`
        SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
        WHERE conrelid = 'odds_data.odds_price'::regclass AND conname = 'odds_price_source_check'
      `);
      const zeroSources = [
        ...(asianHandicapZero || existing?.definition.includes("'asian_odds_portal'") ? ['asian_odds_portal'] : []),
        ...(localHandicapZero || existing?.definition.includes("'football_charts'") ? ['football_charts', 'vigarchive'] : []),
      ].map(pg.escapeLiteral).join(', ');
      await db.query(`
        ALTER TABLE odds_data.odds_price
          DROP CONSTRAINT IF EXISTS odds_price_source_check,
          ADD CONSTRAINT odds_price_source_check CHECK (
            source IN ('primatips', 'odds_history')
            OR (source IN (${zeroSources}) AND market = 'asian_handicap' AND line = '0')
          )
      `);
    }
    const tables = Object.keys(views).map((table) => `${storage.schema}.${table}`).join(', ');
    await db.query(`CREATE SCHEMA IF NOT EXISTS ${contract} AUTHORIZATION ${ownerRole}`);
    const { rows: [schema] } = await db.query<{ owned: boolean }>(`
      SELECT nspowner = (SELECT oid FROM pg_roles WHERE rolname = $1) AS owned
      FROM pg_namespace WHERE nspname = $2
    `, [owner, contract]);
    if (!schema?.owned) throw new Error('The collector role must own odds_read_v1');

    await db.query(`GRANT USAGE ON SCHEMA ${storage.schema} TO ${ownerRole}`);
    await db.query(`GRANT SELECT ON TABLE ${tables} TO ${ownerRole}`);
    await db.query(`SET LOCAL ROLE ${ownerRole}`);
    await db.query(`REVOKE ALL ON SCHEMA ${contract} FROM PUBLIC, ${readerRole}`);
    await db.query(`GRANT USAGE ON SCHEMA ${contract} TO ${readerRole}`);
    for (const [table, columns] of Object.entries(views)) {
      const view = `${contract}.${table}`;
      await db.query(`CREATE OR REPLACE VIEW ${view} AS SELECT ${columns} FROM ${storage.schema}.${table}`);
      await db.query(`REVOKE ALL ON TABLE ${view} FROM PUBLIC, ${readerRole}`);
      await db.query(`GRANT SELECT ON TABLE ${view} TO ${readerRole}`);
    }
    const { rows: [permissions] } = await db.query<{ can_write: boolean }>(`
      SELECT has_schema_privilege($1, $2, 'CREATE') OR EXISTS (
        SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $2 AND (
          has_table_privilege($1, c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE')
          OR has_any_column_privilege($1, c.oid, 'INSERT,UPDATE')
        )
      ) AS can_write
    `, [reader, contract]);
    if (!permissions || permissions.can_write) throw new Error('The reader role inherits write access to odds_read_v1');
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}
