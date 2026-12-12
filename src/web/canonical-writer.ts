import type { Pool, PoolClient } from 'pg';
import type { PgBoss } from 'pg-boss';
import { readCanonicalBatch } from './canonical-captures.ts';
import type { CanonicalCapture, CanonicalRejection, HandicapSources } from './canonical-captures.ts';
import { canonicalWriterLock } from './canonical-storage.ts';

const jobName = 'odds-write-canonical';
const batchSize = 500;

type FixtureMatch = { id: string } | CanonicalRejection;
type Receipt = { captureId: string } & Partial<CanonicalRejection>;
type WriteTotals = { fixtures: number; prices: number; results: number; captures: number; rejected: number; dropped: number };

const identities = {
  league: ['championship', 'championship_alias', 'championship_id'],
  team: ['team', 'team_alias', 'team_id'],
} as const;

async function aliasId(db: PoolClient, kind: keyof typeof identities, source: string, name: string) {
  const [table, alias, key] = identities[kind];
  const { rows: [existing] } = await db.query<{ id: string }>(
    `SELECT ${key} AS id FROM odds_data.${alias} WHERE source = $1 AND source_name = $2`,
    [source, name],
  );
  if (existing) return existing.id;
  const { rows: [created] } = await db.query<{ id: string }>(
    `INSERT INTO odds_data.${table} (id, name) VALUES (gen_random_uuid(), $1) RETURNING id`,
    [name],
  );
  if (!created) throw new Error(`Could not create ${kind} identity`);
  await db.query(
    `INSERT INTO odds_data.${alias} (source, source_name, ${key}) VALUES ($1, $2, $3)`,
    [source, name, created.id],
  );
  return created.id;
}

async function saveFixture(db: PoolClient, { identity, refs }: CanonicalCapture, totals: WriteTotals): Promise<FixtureMatch> {
  const { rows: matches } = await db.query<{ fixture_id: string }>(`
    SELECT DISTINCT ref.fixture_id FROM odds_data.fixture_ref ref
    JOIN jsonb_to_recordset($1::jsonb) AS candidate(source text, external_id text)
      USING (source, external_id)
  `, [JSON.stringify(refs)]);
  if (matches.length > 1) {
    return {
      reason: 'fixture refs point to different fixtures',
      retryable: false,
      issues: { fixtureIds: matches.map(({ fixture_id }) => fixture_id) },
    };
  }

  let id = matches[0]?.fixture_id;
  if (id) {
    await db.query('SELECT id FROM odds_data.fixture WHERE id = $1 FOR UPDATE', [id]);
    const { rows: [blocked] } = await db.query(`
      SELECT id FROM odds_data.fixture_result WHERE fixture_id = $1 AND received_at <= $2 LIMIT 1
    `, [id, identity.kickoff_at]);
    if (blocked) {
      return {
        reason: 'kickoff move refused: a result was received by the new kickoff',
        retryable: true,
        issues: { fixtureId: id, newKickoffAt: identity.kickoff_at },
      };
    }
  }

  const source = refs[0].source;
  const fields = [
    await aliasId(db, 'league', source, identity.competition),
    await aliasId(db, 'team', source, identity.home_team),
    await aliasId(db, 'team', source, identity.away_team),
    identity.kickoff_at,
  ];
  if (id) {
    await db.query(`
      UPDATE odds_data.fixture
      SET championship_id = $1, home_team_id = $2, away_team_id = $3, kickoff_at = $4, updated_at = now()
      WHERE id = $5 AND (championship_id, home_team_id, away_team_id, kickoff_at)
        IS DISTINCT FROM ($1::uuid, $2::uuid, $3::uuid, $4::timestamptz)
    `, [...fields, id]);
  } else {
    const { rows: [created] } = await db.query<{ id: string }>(`
      INSERT INTO odds_data.fixture (id, championship_id, home_team_id, away_team_id, kickoff_at, updated_at)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, now()) RETURNING id
    `, fields);
    if (!created) throw new Error('Could not create canonical fixture');
    id = created.id;
    totals.fixtures += 1;
  }
  await db.query(`
    INSERT INTO odds_data.fixture_ref (source, external_id, fixture_id)
    SELECT source, external_id, $2 FROM jsonb_to_recordset($1::jsonb) AS ref(source text, external_id text)
    ON CONFLICT (source, external_id) DO NOTHING
  `, [JSON.stringify(refs), id]);
  return { id };
}

async function saveRecords(db: PoolClient, capture: CanonicalCapture, fixtureId: string, totals: WriteTotals) {
  const source = [capture.source, capture.sourceRecord, capture.sourceUrl, capture.receivedAt];
  if (capture.prices.length) {
    const { rowCount } = await db.query(`
      INSERT INTO odds_data.odds_price (
        fixture_id, market, line, outcome, price, source, source_record, source_url, received_at, bookmaker
      )
      SELECT $1, market, line, outcome, price, $2, $3, $4, $5, $6
      FROM jsonb_to_recordset($7::jsonb) AS odds(market text, line text, outcome text, price numeric)
      ON CONFLICT (source_record, market, line, outcome) DO NOTHING
    `, [fixtureId, ...source, capture.bookmaker, JSON.stringify(capture.prices)]);
    totals.prices += rowCount ?? 0;
  }
  if (capture.result) {
    const { rowCount } = await db.query(`
      INSERT INTO odds_data.fixture_result (
        fixture_id, home_goals, away_goals, source, source_record, source_url, received_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (source_record) DO NOTHING
    `, [fixtureId, capture.result.home, capture.result.away, ...source]);
    totals.results += rowCount ?? 0;
  }
}

async function saveReceipts(db: PoolClient, receipts: Receipt[]) {
  await db.query(`
    INSERT INTO odds_data.collected_capture_import (capture_id, outcome, reason, retryable, issues)
    SELECT capture_id, CASE WHEN reason IS NULL THEN 'imported' ELSE 'rejected' END,
      reason, coalesce(retryable, false), issues
    FROM jsonb_to_recordset($1::jsonb) AS receipt(capture_id bigint, reason text, retryable bool, issues jsonb)
    ON CONFLICT (capture_id) DO UPDATE SET outcome = EXCLUDED.outcome, reason = EXCLUDED.reason,
      retryable = EXCLUDED.retryable, issues = EXCLUDED.issues, imported_at = now()
  `, [JSON.stringify(receipts.map(({ captureId, reason, retryable, issues }) => ({
    capture_id: captureId, reason, retryable, issues,
  })))]);
}

async function processBatch(pool: Pool, after: string, totals: WriteTotals, handicapSources: HandicapSources) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [canonicalWriterLock]);
    const batch = await readCanonicalBatch(db, after, batchSize, handicapSources);
    if (!batch) {
      await db.query('COMMIT');
      return null;
    }
    const fixtures = new Map<string, FixtureMatch>();
    const receipts: Receipt[] = [...batch.rejected];
    for (const capture of batch.accepted) {
      const { external_id: collectorId } = capture.refs[1];
      let fixture = fixtures.get(collectorId);
      if (!fixture) {
        fixture = await saveFixture(db, capture, totals);
        fixtures.set(collectorId, fixture);
      }
      if ('reason' in fixture) receipts.push({ ...fixture, captureId: capture.captureId });
      else {
        await saveRecords(db, capture, fixture.id, totals);
        receipts.push({ captureId: capture.captureId });
        totals.captures += 1;
        totals.dropped += capture.dropped.length;
      }
    }
    await saveReceipts(db, receipts);
    await db.query('COMMIT');
    totals.rejected += receipts.filter(({ reason }) => reason !== undefined).length;
    return batch.lastCaptureId;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export async function writeCanonicalCaptures(pool: Pool, signal?: AbortSignal, handicapSources: HandicapSources = {}) {
  const totals: WriteTotals = { fixtures: 0, prices: 0, results: 0, captures: 0, rejected: 0, dropped: 0 };
  let after: string | null = '0';
  while (after !== null) {
    signal?.throwIfAborted();
    after = await processBatch(pool, after, totals, handicapSources);
  }
  return totals;
}

export async function registerCanonicalWriter(boss: PgBoss, pool: Pool,
  { log = console.log, ...handicapSources }: HandicapSources & { log?: typeof console.log } = {}) {
  // Start only once the storage and the source-specific constraints are available.
  await pool.query('SELECT capture_id FROM odds_data.collected_capture_import LIMIT 0');
  const requiredSources = [
    ...(handicapSources.asianHandicapZero ? ['asian_odds_portal'] : []),
    ...(handicapSources.localHandicapZero ? ['football_charts', 'vigarchive'] : []),
  ];
  if (requiredSources.length) {
    const { rows } = await pool.query<{ source: string }>(`
      SELECT source FROM unnest($1::text[]) AS source
      WHERE NOT EXISTS (
        SELECT FROM pg_constraint WHERE conrelid = 'odds_data.odds_price'::regclass
          AND conname = 'odds_price_source_check'
          AND strpos(pg_get_constraintdef(oid), source) > 0
      ) OR strpos(pg_get_viewdef('odds_read_v1.odds_price'::regclass), source) = 0
    `, [requiredSources]);
    if (rows.length) throw new Error(`Publish handicap zero sources before enabling their writer: ${rows.map(({ source }) => source).join(', ')}`);
  }
  await boss.createQueue(jobName, { policy: 'exclusive', retryLimit: 4, retryDelay: 60 });
  await boss.work(jobName, async ([job]) => {
    if (!job) return;
    const totals = await writeCanonicalCaptures(pool, job.signal, handicapSources);
    log(JSON.stringify({ event: 'web_canonical_written', ...totals }));
  });
  await boss.schedule(jobName, '10 * * * *', {}, { missed: 'once', tz: 'UTC' });
  await boss.send(jobName, {});
}
