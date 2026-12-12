import type { PoolClient } from 'pg';
import { z } from 'zod';
import { localArchiveSources, localObservationPrefix, parseLocalObservationKey } from './local-handicap-source.ts';

export type HandicapSources = { asianHandicapZero?: boolean; localHandicapZero?: boolean };

const sources = new Map([
  ['primatips.com', { name: 'primatips', phase: null }],
  ['oddshistory.io', { name: 'odds_history', phase: 'closing' }],
]);
const competitions = new Set(['premier-league-england', '2-bundesliga-germany']);

const markets = new Map([
  ['1x2', { selections: ['home', 'draw', 'away'], lined: false }],
  ['btts', { selections: ['yes', 'no'], lined: false }],
  ['double_chance', { selections: ['home_or_draw', 'away_or_draw'], lined: false }],
  ['totals', { selections: ['over', 'under'], lined: true }],
  ['asian_handicap', { selections: ['home', 'away'], lined: true }],
]);

const captureFields = z.object({
  fixture_id: z.uuid(),
  provider: z.string().min(1),
  external_id: z.string().min(1),
  competition: z.string().min(1),
  source_url: z.url({ protocol: /^https?$/ }),
  bookmaker: z.string().min(1).nullable(),
  quote_phase: z.string().nullable(),
  capture_kind: z.enum(['refresh', 'archive']),
  kickoff_at: z.date().nullable(),
  home_team: z.string().min(1),
  away_team: z.string().min(1),
  received_at: z.date(),
  home_goals: z.number().int().nonnegative().nullable(),
  away_goals: z.number().int().nonnegative().nullable(),
});
const identityFields = z.object({
  fixture_id: z.uuid(),
  competition: z.string().min(1),
  home_team: z.string().min(1),
  away_team: z.string().min(1),
  kickoff_at: z.date(),
  home_goals: z.number().int().nonnegative().nullable(),
  away_goals: z.number().int().nonnegative().nullable(),
});

type CanonicalIdentity = z.infer<typeof identityFields>;
type CaptureRow = Pick<z.infer<typeof captureFields>, 'fixture_id' | 'source_url'> & { id: string; capture_key: string };
type PriceRow = { capture_id: string; market: string; line: string; selection: string; price: string };
type CanonicalOffer = { market: string; line: string; outcome: string };
type CanonicalPrices = {
  prices: (CanonicalOffer & { price: string })[];
  dropped: CanonicalOffer[];
};
type FixtureRef = { source: string; external_id: string };
export type CanonicalRejection = { reason: string; retryable: boolean; issues?: Record<string, unknown> };
export type CanonicalCapture = CanonicalPrices & {
  identity: CanonicalIdentity;
  captureId: string;
  source: string;
  sourceUrl: string;
  sourceRecord: string;
  bookmaker: string | null;
  receivedAt: Date;
  result: { home: number; away: number } | null;
  refs: [FixtureRef, FixtureRef];
};

function priceLine(line: string) {
  const raw = line.trim();
  if (!raw) return '';
  const parts = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(raw);
  const [, sign, units, decimals = ''] = parts ?? [];
  if (!units) return null;
  const whole = units.replace(/^0+(?=\d)/, '');
  const fraction = decimals.replace(/0+$/, '');
  if (whole === '0' && !fraction) return '0';
  return `${sign === '-' ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

function capturePrices(entries: PriceRow[]): CanonicalPrices | CanonicalRejection {
  const prices: CanonicalPrices['prices'] = [];
  const dropped: CanonicalOffer[] = [];
  const seen = new Set<string>();
  for (const { market, line, selection, price } of entries) {
    if (!market || !selection) {
      return { reason: 'invalid price row', retryable: true, issues: { market, selection } };
    }
    const definition = markets.get(market);
    const canonical = priceLine(line);
    if (!definition || !definition.selections.includes(selection) || canonical === null ||
      definition.lined !== (canonical !== '')) {
      dropped.push({ market, line, outcome: selection });
      continue;
    }
    if (!/^\d{1,5}\.\d{4}$/.test(price)) {
      return { reason: 'invalid price row', retryable: true, issues: { price } };
    }
    if (Number(price) <= 1) return { reason: 'price not above 1', retryable: false, issues: { price } };
    const key = JSON.stringify([market, canonical, selection]);
    if (seen.has(key)) {
      return { reason: 'repeated price', retryable: false, issues: { market, line: canonical, outcome: selection } };
    }
    seen.add(key);
    prices.push({ market, line: canonical, outcome: selection, price });
  }
  return { prices, dropped };
}

function rejectHandicap(row: z.infer<typeof captureFields>, identity: CanonicalIdentity,
  odds: CanonicalPrices, archive: boolean): CanonicalRejection | undefined {
  if (row.provider !== 'primatips' || row.competition !== identity.competition ||
      row.home_team !== identity.home_team || row.away_team !== identity.away_team ||
      row.kickoff_at?.getTime() !== identity.kickoff_at.getTime()) {
    return { reason: 'handicap fixture differs from PrimaTips', retryable: true };
  }
  if (archive) {
    if (row.capture_kind !== 'archive' || row.received_at < identity.kickoff_at ||
        row.home_goals === null || row.away_goals === null ||
        row.home_goals !== identity.home_goals || row.away_goals !== identity.away_goals) {
      return { reason: 'invalid archived handicap capture', retryable: true };
    }
  } else if (row.quote_phase !== null || row.capture_kind !== 'refresh' ||
             row.received_at >= identity.kickoff_at || row.home_goals !== null || row.away_goals !== null) {
    return { reason: 'invalid upcoming handicap capture', retryable: false };
  }
  if (odds.prices.length !== 2 || odds.dropped.length ||
      odds.prices.some(({ market, line }) => market !== 'asian_handicap' || line !== '0')) {
    return { reason: 'expected both prices for handicap zero', retryable: false };
  }
}

function normalize(capture: CaptureRow, identity: CanonicalIdentity | undefined, entries: PriceRow[],
  { asianHandicapZero, localHandicapZero }: HandicapSources):
  CanonicalCapture | CanonicalRejection {
  const parsed = captureFields.safeParse(capture);
  if (!parsed.success) {
    return { reason: 'invalid capture', retryable: true, issues: z.flattenError(parsed.error).fieldErrors };
  }
  const row = parsed.data;
  const sourceUrl = capture.source_url;
  const hostname = new URL(sourceUrl).hostname.replace(/^www\./, '');
  const isAsianOddsPortal = asianHandicapZero && hostname === 'asianoddsportal.com';
  const localArchive = localHandicapZero && Object.hasOwn(localArchiveSources, sourceUrl)
    ? localArchiveSources[sourceUrl as keyof typeof localArchiveSources] : undefined;
  const source = localArchive ? { name: localArchive.source, phase: localArchive.phase }
    : isAsianOddsPortal ? { name: 'asian_odds_portal' } : sources.get(hostname);
  if (!source) return { reason: 'unknown source', retryable: true, issues: { sourceUrl } };
  if ('phase' in source && row.quote_phase !== source.phase) {
    return { reason: 'unsupported quote phase', retryable: true, issues: { quotePhase: row.quote_phase } };
  }
  if (!row.kickoff_at) return { reason: 'no kickoff', retryable: false };
  if (!identity) return { reason: 'no provider capture with a kickoff for the fixture', retryable: true };
  if (!competitions.has(identity.competition)) {
    return { reason: 'competition not allow-listed', retryable: true, issues: { competition: identity.competition } };
  }
  // Odds History matches the primary archive by teams and date. A widely different time signals
  // the wrong fixture, rather than a correction to the primary provider's kickoff.
  if (source.name === 'odds_history' && Math.abs(row.kickoff_at.getTime() - identity.kickoff_at.getTime()) > 36 * 3600_000) {
    return { reason: "kickoff differs from the provider's", retryable: true };
  }

  const { home_goals: home, away_goals: away } = row;
  const result = source.name === row.provider && home !== null && away !== null ? { home, away } : null;
  if (result && row.received_at <= identity.kickoff_at) {
    return { reason: 'score received by kickoff', retryable: false };
  }
  const odds = capturePrices(entries);
  if ('reason' in odds) return odds;
  if (localArchive) {
    const observation = parseLocalObservationKey(capture.capture_key);
    if (!observation || observation[0] !== sourceUrl || !row.bookmaker ||
      !(Date.parse(observation[3]) < row.kickoff_at.getTime()) || row.competition !== localArchive.competition) {
      return { reason: 'invalid local archive provenance', retryable: false };
    }
  }
  if (isAsianOddsPortal || localArchive) {
    const invalidHandicap = rejectHandicap(row, identity, odds, Boolean(localArchive) || row.quote_phase === 'closing');
    if (invalidHandicap) return invalidHandicap;
  }

  return {
    ...odds,
    identity,
    captureId: capture.id,
    source: source.name,
    sourceUrl,
    sourceRecord: `odds_collector:capture:${capture.id}`,
    bookmaker: row.bookmaker,
    receivedAt: row.received_at,
    result,
    refs: [
      { source: row.provider, external_id: row.external_id },
      { source: 'odds_collector', external_id: row.fixture_id },
    ],
  };
}

export async function readCanonicalBatch(db: PoolClient, after: string, limit: number, handicapSources: HandicapSources) {
  // An ID is only a cursor within this run. Later transactions can commit lower capture IDs.
  const { rows: captures } = await db.query<CaptureRow>(`
    SELECT c.*, f.provider, f.external_id
    FROM odds_collector.fixture_capture c JOIN odds_collector.fixture f ON f.id = c.fixture_id
    WHERE c.id > $1 AND ($3::boolean OR NOT starts_with(c.capture_key, $4))
      AND NOT EXISTS (
      SELECT FROM odds_data.collected_capture_import i WHERE i.capture_id = c.id AND NOT i.retryable
    )
    ORDER BY c.id LIMIT $2
  `, [after, limit, handicapSources.localHandicapZero ?? false, localObservationPrefix]);
  const last = captures.at(-1);
  if (!last) return null;

  const { rows: identities } = await db.query(`
    SELECT DISTINCT ON (c.fixture_id) c.fixture_id, c.competition, c.home_team, c.away_team,
      c.kickoff_at, c.home_goals, c.away_goals
    FROM odds_collector.fixture_capture c JOIN odds_collector.fixture f ON f.id = c.fixture_id
    JOIN unnest($2::text[], $3::text[]) AS source(host, name) ON source.name = f.provider
      AND substring(c.source_url from '^https?://(?:www[.])?([^/:?#]+)') = source.host
    WHERE c.kickoff_at IS NOT NULL AND c.fixture_id = ANY($1::uuid[])
    ORDER BY c.fixture_id, c.received_at DESC, c.id DESC
  `, [
    [...new Set(captures.map(({ fixture_id }) => fixture_id))],
    [...sources.keys()], [...sources.values()].map(({ name }) => name),
  ]);
  const { rows: prices } = await db.query<PriceRow>(`
    SELECT capture_id, market, line, selection, price::text
    FROM odds_collector.odds WHERE capture_id = ANY($1::bigint[])
  `, [captures.map(({ id }) => id)]);
  const identitiesByFixture = new Map<string, CanonicalIdentity>();
  for (const candidate of identities) {
    const identity = identityFields.safeParse(candidate);
    if (identity.success) identitiesByFixture.set(identity.data.fixture_id, identity.data);
  }
  const pricesByCapture = Map.groupBy(prices, ({ capture_id }) => capture_id);
  const accepted: CanonicalCapture[] = [];
  const rejected: (CanonicalRejection & { captureId: string })[] = [];
  for (const row of captures) {
    const normalized = normalize(row, identitiesByFixture.get(row.fixture_id),
      pricesByCapture.get(row.id) ?? [], handicapSources);
    if ('reason' in normalized) rejected.push({ ...normalized, captureId: row.id });
    else accepted.push(normalized);
  }
  return { accepted, rejected, lastCaptureId: last.id };
}
