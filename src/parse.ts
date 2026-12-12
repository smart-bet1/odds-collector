type Market = { key: string; line: number | null; selections: string[]; pattern: RegExp };

type OddsSnapshot = {
  fixtureId: number;
  bookmakerId: number;
  bookmaker: string;
  providerMarketId: number;
  market: string;
  period: 'full_time';
  line: number | null;
  outcomes: Record<string, number>;
  providerUpdatedAt: string | null;
  kickoffAt: string;
};

type FixtureRow = {
  fixture?: { date?: unknown; id?: unknown; status?: { short?: unknown } | null } | null;
  league?: { id?: unknown; name?: unknown; season?: unknown } | null;
  teams?: { home?: unknown; away?: unknown } | null;
  score?: { fulltime?: { home?: unknown; away?: unknown } | null } | null;
};

type OddsRow = { fixture?: { date?: unknown } | null; update?: unknown; bookmakers?: unknown };
type Bookmaker = { id?: unknown; name?: unknown; bets?: unknown };
type Bet = { id?: unknown; name?: unknown; values?: unknown };

const markets = new Map<string, Market>([
  ['Match Winner', { key: '1x2', line: null, selections: ['home', 'draw', 'away'], pattern: /^(Home|Draw|Away)$/i }],
  ['Asian Handicap', { key: 'asian_handicap', line: 0, selections: ['home', 'away'], pattern: /^(Home|Away)\s+([+-]?(?:\d+(?:\.\d+)?|\.\d+))$/i }],
  ['Goals Over/Under', { key: 'total_goals', line: 2.5, selections: ['over', 'under'], pattern: /^(Over|Under)\s+(\d+(?:\.\d+)?)$/i }],
  ['Both Teams Score', { key: 'btts', line: null, selections: ['yes', 'no'], pattern: /^(Yes|No)$/i }],
  ['Both Teams to Score', { key: 'btts', line: null, selections: ['yes', 'no'], pattern: /^(Yes|No)$/i }],
]);

export function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function utc(value: unknown) {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function fullTime(score: NonNullable<FixtureRow['score']>['fulltime']) {
  if (typeof score?.home !== 'number' || !Number.isSafeInteger(score.home) || score.home < 0 ||
      typeof score.away !== 'number' || !Number.isSafeInteger(score.away) || score.away < 0) return null;
  return { home: score.home, away: score.away };
}

export function parseFixture(row: unknown) {
  const { fixture, league, teams, score } = (row ?? {}) as FixtureRow;
  const kickoffAt = utc(fixture?.date);
  const status = fixture?.status?.short;
  if (!positiveId(fixture?.id) || !positiveId(league?.id) || !kickoffAt || typeof status !== 'string') return null;
  return {
    fixtureId: fixture.id,
    leagueId: league.id,
    league: league.name,
    season: league.season,
    kickoffAt,
    status,
    home: teams?.home,
    away: teams?.away,
    fullTime: fullTime(score?.fulltime),
    score,
  };
}

function outcomes(values: unknown[], market: Market) {
  const prices = new Map<string, number>();
  for (const entry of values) {
    const { value, odd } = (entry ?? {}) as { value?: unknown; odd?: unknown };
    const match = typeof value === 'string' ? market.pattern.exec(value.trim()) : null;
    if (!match?.[1] || (market.line !== null && Number(match[2]) !== market.line)) continue;
    const selection = match[1].toLowerCase();
    const price = typeof odd === 'string' && /^\d+(?:\.\d+)?$/.test(odd) ? Number(odd) : NaN;
    if (!Number.isFinite(price) || price <= 1 || (prices.has(selection) && prices.get(selection) !== price)) return null;
    prices.set(selection, price);
  }
  const selected: Record<string, number> = {};
  for (const selection of market.selections) {
    const price = prices.get(selection);
    if (price === undefined) return null;
    selected[selection] = price;
  }
  return selected;
}

export type StoredFixture = NonNullable<ReturnType<typeof parseFixture>>;

export function* parseOdds(payload: unknown, observedAt: string, fixture?: StoredFixture): Generator<OddsSnapshot> {
  const row = (payload ?? {}) as OddsRow;
  const kickoffAt = utc(row.fixture?.date);
  const providerUpdatedAt = utc(row.update);
  if (!fixture || fixture.status !== 'NS' || !kickoffAt ||
      kickoffAt !== fixture.kickoffAt || observedAt >= kickoffAt ||
      (providerUpdatedAt && providerUpdatedAt >= kickoffAt)) return;

  if (!Array.isArray(row.bookmakers)) return;
  for (const entry of row.bookmakers as (Bookmaker | null)[]) {
    if (!positiveId(entry?.id) || typeof entry.name !== 'string' || !Array.isArray(entry.bets)) continue;
    const uniqueMarkets = new Map<string, OddsSnapshot | null>();
    for (const bet of entry.bets as (Bet | null)[]) {
      if (!bet || typeof bet.name !== 'string' || !positiveId(bet.id) || !Array.isArray(bet.values)) continue;
      const market = markets.get(bet.name);
      if (!market) continue;
      const prices = outcomes(bet.values, market);
      const existing = uniqueMarkets.get(market.key);
      if (uniqueMarkets.has(market.key)) {
        if (!existing || JSON.stringify(existing.outcomes) !== JSON.stringify(prices)) uniqueMarkets.set(market.key, null);
        continue;
      }
      uniqueMarkets.set(market.key, prices && {
        fixtureId: fixture.fixtureId,
        bookmakerId: entry.id,
        bookmaker: entry.name,
        providerMarketId: bet.id,
        market: market.key,
        period: 'full_time',
        line: market.line,
        outcomes: prices,
        providerUpdatedAt,
        kickoffAt,
      });
    }
    for (const snapshot of uniqueMarkets.values()) {
      if (snapshot) yield snapshot;
    }
  }
}
