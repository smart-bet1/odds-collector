import pg from 'pg';
import type { ClientBase } from 'pg';

export const canonicalWriterLock = 'fixtures.import-collected-odds';

const tables = [
  'championship', 'championship_alias', 'team', 'team_alias', 'fixture',
  'fixture_ref', 'fixture_result', 'odds_price', 'collected_capture_import',
];
const sequences = ['fixture_result_id_seq', 'odds_price_id_seq'];
const routines = [
  'fixture_recompute_available_at', 'fixture_result_set_available_at', 'odds_price_set_available_at',
];

type StorageSchema = 'public' | 'odds_data';
type StorageTransfer = { direction: string; owner: string; reader: string; legacyOwner: string };
const qualified = (schema: StorageSchema, names: string[]) => names.map((name) => `${schema}.${name}`).join(', ');

async function replaceAvailabilityRoutines(db: ClientBase, schema: StorageSchema) {
  await db.query(`
    CREATE OR REPLACE FUNCTION ${schema}.odds_price_set_available_at()
    RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
    DECLARE
      kickoff timestamptz;
    BEGIN
      SELECT kickoff_at INTO kickoff FROM ${schema}.fixture WHERE id = NEW.fixture_id FOR SHARE;
      NEW.available_at := LEAST(NEW.received_at, kickoff);
      RETURN NEW;
    END;
    $$;

    CREATE OR REPLACE FUNCTION ${schema}.fixture_result_set_available_at()
    RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
    DECLARE
      kickoff timestamptz;
    BEGIN
      SELECT kickoff_at INTO kickoff FROM ${schema}.fixture WHERE id = NEW.fixture_id FOR SHARE;
      IF NEW.received_at <= kickoff THEN
        RAISE EXCEPTION 'fixture_result received at % is not after kickoff % of fixture %',
          NEW.received_at, kickoff, NEW.fixture_id USING ERRCODE = 'check_violation';
      END IF;
      NEW.available_at := LEAST(NEW.received_at, kickoff + interval '3 hours');
      RETURN NEW;
    END;
    $$;

    CREATE OR REPLACE FUNCTION ${schema}.fixture_recompute_available_at()
    RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
    BEGIN
      UPDATE ${schema}.odds_price SET available_at = available_at WHERE fixture_id = NEW.id;
      UPDATE ${schema}.fixture_result SET available_at = available_at WHERE fixture_id = NEW.id;
      RETURN NULL;
    END;
    $$;
  `);
}

async function verifyRoles(db: ClientBase, owner: string, reader: string, legacyOwner: string) {
  const { rows: [roles] } = await db.query<{ valid: boolean }>(`
    SELECT NOT writer.rolsuper AND NOT consumer.rolsuper
      AND reader_schema.oid IS NOT NULL AND reader_schema.nspowner = writer.oid
      AND NOT pg_has_role(consumer.oid, writer.oid, 'MEMBER')
      AND NOT pg_has_role(consumer.oid, legacy.oid, 'MEMBER') AS valid
    FROM pg_roles writer CROSS JOIN pg_roles consumer CROSS JOIN pg_roles legacy
    LEFT JOIN pg_namespace reader_schema ON reader_schema.nspname = 'odds_read_v1'
    WHERE writer.rolname = $1 AND consumer.rolname = $2 AND legacy.rolname = $3
  `, [owner, reader, legacyOwner]);
  if (!roles?.valid || owner === legacyOwner) {
    throw new Error('Expected separate collector, application and legacy roles and a published contract');
  }
}

async function verifyTableOwners(db: ClientBase, schema: StorageSchema, owner: string) {
  const { rows: [row] } = await db.query<{ owned: number }>(`
    SELECT count(*)::int AS owned
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND c.relkind = 'r' AND c.relname = ANY($2::text[])
      AND pg_get_userbyid(c.relowner) = $3
  `, [schema, tables, owner]);
  if (row?.owned !== tables.length) throw new Error(`Expected canonical tables owned by ${owner} in ${schema}`);
}

async function verifyConsumerAccess(db: ClientBase, reader: string) {
  const { rows: [row] } = await db.query<{ has_direct_access: boolean }>(`
    SELECT has_schema_privilege($1, 'odds_data', 'USAGE,CREATE')
      OR has_schema_privilege($1, 'odds_collector', 'USAGE,CREATE') OR EXISTS (
      SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'odds_data' AND c.relname = ANY($2::text[]) AND (
        (c.relkind = 'r' AND (
          has_table_privilege($1, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_any_column_privilege($1, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
        )) OR
        (c.relkind = 'S' AND has_sequence_privilege($1, c.oid, 'USAGE,SELECT,UPDATE'))
      )
    ) AS has_direct_access
  `, [reader, [...tables, ...sequences]]);
  if (!row || row.has_direct_access) throw new Error('The Smart Bet role still inherits access to collector storage');
}

// Stop the current writer before moving storage. The existing views and foreign keys keep pointing
// at the same objects, including after rollback. Owned sequences move with their tables.
export async function transferCanonicalStorage(db: ClientBase, { direction, owner, reader, legacyOwner }: StorageTransfer) {
  if (direction !== 'to-collector' && direction !== 'to-smartbet') {
    throw new Error('Use to-collector or to-smartbet');
  }
  const movingToCollector = direction === 'to-collector';
  const from = movingToCollector ? 'public' : 'odds_data';
  const to = movingToCollector ? 'odds_data' : 'public';
  const destinationOwner = pg.escapeIdentifier(movingToCollector ? owner : legacyOwner);
  const ownerRole = pg.escapeIdentifier(owner);
  const readerRole = pg.escapeIdentifier(reader);

  await db.query('BEGIN');
  try {
    await db.query("SET LOCAL lock_timeout = '10s'");
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [canonicalWriterLock]);
    await verifyRoles(db, owner, reader, legacyOwner);
    await verifyTableOwners(db, from, movingToCollector ? legacyOwner : owner);

    if (movingToCollector) {
      await db.query(`CREATE SCHEMA IF NOT EXISTS odds_data AUTHORIZATION ${ownerRole}`);
      const { rows: [schema] } = await db.query<{ owned: boolean }>(`
        SELECT pg_get_userbyid(nspowner) = $1 AS owned FROM pg_namespace WHERE nspname = 'odds_data'
      `, [owner]);
      if (!schema?.owned) throw new Error('The collector role must own odds_data');
    }

    for (const table of tables) {
      await db.query(`ALTER TABLE ${from}.${table} SET SCHEMA ${to}`);
      await db.query(`ALTER TABLE ${to}.${table} OWNER TO ${destinationOwner}`);
    }
    for (const routine of routines) {
      await db.query(`ALTER FUNCTION ${from}.${routine}() SET SCHEMA ${to}`);
      await db.query(`ALTER FUNCTION ${to}.${routine}() OWNER TO ${destinationOwner}`);
    }
    await replaceAvailabilityRoutines(db, to);

    if (movingToCollector) {
      await db.query(`
        REVOKE ALL ON SCHEMA odds_data FROM PUBLIC, ${readerRole};
        REVOKE ALL ON TABLE ${qualified(to, tables)} FROM PUBLIC, ${readerRole};
        REVOKE ALL ON SEQUENCE ${qualified(to, sequences)} FROM PUBLIC, ${readerRole};
        REVOKE ALL ON SCHEMA odds_collector FROM ${readerRole};
        REVOKE ALL ON ALL TABLES IN SCHEMA odds_collector FROM ${readerRole};
        ALTER DEFAULT PRIVILEGES FOR ROLE ${ownerRole} IN SCHEMA odds_collector
          REVOKE SELECT ON TABLES FROM ${readerRole};
      `);
      await verifyConsumerAccess(db, reader);
    } else {
      await db.query(`
        REVOKE ALL ON TABLE ${qualified(to, tables)} FROM ${ownerRole};
        REVOKE ALL ON SEQUENCE ${qualified(to, sequences)} FROM ${ownerRole};
        GRANT SELECT ON TABLE ${qualified(to, tables)} TO ${ownerRole};
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${qualified(to, tables)} TO ${readerRole};
        GRANT USAGE, SELECT ON SEQUENCE ${qualified(to, sequences)} TO ${readerRole};
        GRANT USAGE ON SCHEMA odds_collector TO ${readerRole};
        GRANT SELECT ON ALL TABLES IN SCHEMA odds_collector TO ${readerRole};
        ALTER DEFAULT PRIVILEGES FOR ROLE ${ownerRole} IN SCHEMA odds_collector
          GRANT SELECT ON TABLES TO ${readerRole};
      `);
    }

    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}
