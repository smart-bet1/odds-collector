const markets = new Map([
  ['Match Winner', { key: '1x2', line: null, selections: ['home', 'draw', 'away'], pattern: /^(Home|Draw|Away)$/i }],
  ['Asian Handicap', { key: 'asian_handicap', line: 0, selections: ['home', 'away'], pattern: /^(Home|Away)\s+([+-]?(?:\d+(?:\.\d+)?|\.\d+))$/i }],
  ['Goals Over/Under', { key: 'total_goals', line: 2.5, selections: ['over', 'under'], pattern: /^(Over|Under)\s+(\d+(?:\.\d+)?)$/i }],
  ['Both Teams Score', { key: 'btts', line: null, selections: ['yes', 'no'], pattern: /^(Yes|No)$/i }],
  ['Both Teams to Score', { key: 'btts', line: null, selections: ['yes', 'no'], pattern: /^(Yes|No)$/i }],
]);

export function positiveId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function utc(value) {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function fullTime(score) {
  if (!Number.isSafeInteger(score?.home) || score.home < 0 ||
      !Number.isSafeInteger(score?.away) || score.away < 0) return null;
  return { home: score.home, away: score.away };
}

export function parseFixture(row) {
  const { fixture, league, teams, score } = row ?? {};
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

function outcomes(values, market) {
  const prices = new Map();
  for (const entry of values) {
    const { value, odd } = entry ?? {};
    const match = typeof value === 'string' ? market.pattern.exec(value.trim()) : null;
    if (!match || (market.line !== null && Number(match[2]) !== market.line)) continue;
    const selection = match[1].toLowerCase();
    const price = typeof odd === 'string' && /^\d+(?:\.\d+)?$/.test(odd) ? Number(odd) : NaN;
    if (!Number.isFinite(price) || price <= 1 || (prices.has(selection) && prices.get(selection) !== price)) return null;
    prices.set(selection, price);
  }
  if (!market.selections.every((selection) => prices.has(selection))) return null;
  return Object.fromEntries(market.selections.map((selection) => [selection, prices.get(selection)]));
}

export function* parseOdds(row, observedAt, fixture) {
  const kickoffAt = utc(row?.fixture?.date);
  const providerUpdatedAt = utc(row?.update);
  if (!fixture || fixture.status !== 'NS' || !kickoffAt ||
      kickoffAt !== fixture.kickoffAt || observedAt >= kickoffAt ||
      (providerUpdatedAt && providerUpdatedAt >= kickoffAt)) return;

  if (!Array.isArray(row.bookmakers)) return;
  for (const bookmaker of row.bookmakers) {
    if (!positiveId(bookmaker?.id) || typeof bookmaker.name !== 'string' || !Array.isArray(bookmaker.bets)) continue;
    const uniqueMarkets = new Map();
    for (const bet of bookmaker.bets) {
      const market = markets.get(bet?.name);
      if (!market || !positiveId(bet.id) || !Array.isArray(bet.values)) continue;
      const prices = outcomes(bet.values, market);
      const existing = uniqueMarkets.get(market.key);
      if (uniqueMarkets.has(market.key)) {
        if (!existing || JSON.stringify(existing.outcomes) !== JSON.stringify(prices)) uniqueMarkets.set(market.key, null);
        continue;
      }
      uniqueMarkets.set(market.key, prices && {
        fixtureId: fixture.fixtureId,
        bookmakerId: bookmaker.id,
        bookmaker: bookmaker.name,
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
