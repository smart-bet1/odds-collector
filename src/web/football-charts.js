import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { csvFromZip, zipEntries } from '../archive-csv.js';
import { priceSchema } from './html.js';

export const sampleUrl = 'https://www.football-charts.com/samples/fc-odds-archive-sample-germany2-2024-25.zip';
export const archiveUrl = 'https://www.football-charts.com/data';

const leagues = new Map([
  ['germany2', '2-bundesliga-germany'],
  ['premier', 'premier-league-england'],
]);

const primaTipsNames = new Map([
  ['a f c bournemouth', 'bournemouth'],
  ['afc bournemouth', 'bournemouth'],
  ['brighton', 'brighton and hove albion'],
  ['braunschweig', 'eintracht braunschweig'],
  ['e braunschweig', 'eintracht braunschweig'],
  ['darmstadt', 'darmstadt 98'],
  ['dusseldorf', 'fortuna dusseldorf'],
  ['f dusseldorf', 'fortuna dusseldorf'],
  ['fc koln', 'koln'],
  ['hamburger sv', 'hamburger'],
  ['hannover', 'hannover 96'],
  ['karlsruher sc', 'karlsruher'],
  ['leeds united', 'leeds utd'],
  ['man utd', 'manchester utd'],
  ['man united', 'manchester utd'],
  ['manchester united', 'manchester utd'],
  ['man city', 'manchester city'],
  ['newcastle', 'newcastle utd'],
  ['newcastle united', 'newcastle utd'],
  ['nottingham forest', 'nottingham'],
  ['regensburg', 'jahn regensburg'],
  ['schalke', 'schalke 04'],
  ['spurs', 'tottenham'],
  ['tottenham hotspur', 'tottenham'],
  ['ulm', 'ulm 1846'],
  ['wolves', 'wolverhampton'],
]);

function teamKey(name) {
  const key = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replaceAll('&', ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
  return primaTipsNames.get(key) ?? key;
}

export const requiredMarkets = [
  { file: 'odds_1x2', market: '1x2', line: '', periodColumn: true, outcomes: ['home', 'draw', 'away'] },
  { file: 'odds_ah', market: 'asian_handicap', line: '0', outcomes: ['home', 'away'] },
  { file: 'odds_ou', market: 'totals', line: '2.5', periodColumn: true, outcomes: ['over', 'under'] },
  { file: 'odds_bts', market: 'btts', line: '', outcomes: ['yes', 'no'] },
];

function readScore(value) {
  return /^\d{1,2}$/.test(value) ? Number(value) : null;
}

function readMatch(row, source) {
  const competition = leagues.get(row.league);
  if (!competition) return;
  const fixtureDate = z.iso.date().parse(row.match_date);
  const externalId = z.string().regex(/^[A-Za-z0-9]+$/).parse(row.op_id);
  const home = readScore(row.home_goals);
  const away = readScore(row.away_goals);
  if (home === null || away === null || !row.kickoff_time) return;
  const kickoffAt = new Date(z.iso.datetime().parse(`${fixtureDate}T${row.kickoff_time}:00Z`));
  const sourceUrl = new URL(source);
  sourceUrl.hash = `match=${externalId}`;
  return {
    externalId, sourceUrl: sourceUrl.href, competition, fixtureDate, kickoffAt,
    homeTeam: z.string().min(1).parse(row.home_team),
    awayTeam: z.string().min(1).parse(row.away_team),
    score: { home, away },
  };
}

function readClosing(row, market, fixture) {
  if (market.periodColumn && row.scope !== 'ft') {
    return row.scope === 'ht' ? undefined : null;
  }
  if (market.line) {
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(row.line)) return null;
    if (Number(row.line) !== Number(market.line)) return;
  }
  const prices = market.outcomes.map((outcome) => {
    const raw = row[`close_${outcome}`];
    return raw ? priceSchema.safeParse(raw) : undefined;
  });
  if (prices.some((price) => price && !price.success)) return null;
  if (prices.some((price) => !price)) return;
  if (!/^\d+$/.test(row.bookmaker_id) || !row.bookmaker) return null;
  const timestamp = z.iso.datetime({ offset: true }).safeParse(row.close_at);
  if (!timestamp.success) return null;
  const providerObservedAt = new Date(timestamp.data);
  if (providerObservedAt >= fixture.kickoffAt) return null;
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(prices.map(({ data }) => Number(data))))
    .digest('hex');
  return {
    bookmaker: row.bookmaker,
    key: `football-charts:${fixture.externalId}:${row.bookmaker_id}:${market.market}:${providerObservedAt.toISOString()}:${fingerprint}`,
    providerObservedAt,
    quotes: market.outcomes.map((selection, index) => ({
      market: market.market, line: market.line, selection, price: prices[index].data,
    })),
  };
}

export async function backfillFootballCharts(store, archive, source, signal, { apply = false } = {}) {
  const entries = zipEntries(archive);
  const matches = new Map();
  const candidates = new Map();
  const byFixtureId = new Map();
  const unmatchedFixtures = [];
  const counts = { matched: 0, captures: 0, prices: 0, invalidRows: 0 };
  for await (const row of csvFromZip(archive, entries, 'matches')) {
    signal.throwIfAborted();
    const fixture = readMatch(row, source);
    if (!fixture) continue;
    if (matches.has(fixture.externalId)) throw new Error(`Duplicate Football Charts match: ${fixture.externalId}`);
    const date = fixture.fixtureDate;
    if (!candidates.has(date)) candidates.set(date, await store.completedPrimaTipsFixtures(date));
    const matching = candidates.get(date).filter((candidate) =>
      candidate.competition === fixture.competition &&
      candidate.kickoffAt?.getTime() === fixture.kickoffAt.getTime() &&
      candidate.homeGoals === fixture.score.home && candidate.awayGoals === fixture.score.away &&
      teamKey(candidate.homeTeam) === teamKey(fixture.homeTeam) &&
      teamKey(candidate.awayTeam) === teamKey(fixture.awayTeam)
    );
    if (matching.length !== 1) {
      unmatchedFixtures.push({
        externalId: fixture.externalId,
        fixtureDate: date,
        homeTeam: fixture.homeTeam,
        awayTeam: fixture.awayTeam,
        reason: matching.length ? 'ambiguous' : 'missing',
      });
    } else {
      const { fixtureId } = matching[0];
      if (!byFixtureId.has(fixtureId)) byFixtureId.set(fixtureId, []);
      byFixtureId.get(fixtureId).push(fixture.externalId);
    }
    matches.set(fixture.externalId, { fixture, candidate: matching.length === 1 ? matching[0] : undefined });
  }

  for (const [fixtureId, externalIds] of byFixtureId) {
    if (externalIds.length === 1) continue;
    byFixtureId.delete(fixtureId);
    for (const externalId of externalIds) {
      const { fixture } = matches.get(externalId);
      const { fixtureDate, homeTeam, awayTeam } = fixture;
      unmatchedFixtures.push({ externalId, fixtureDate, homeTeam, awayTeam, reason: 'ambiguous' });
      matches.delete(externalId);
    }
  }

  const fixtureIds = [...byFixtureId.keys()];
  counts.matched = fixtureIds.length;
  const before = await store.requiredMarketCoverage(fixtureIds, requiredMarkets);
  const offered = new Map();
  for (const market of requiredMarkets) {
    for await (const row of csvFromZip(archive, entries, market.file)) {
      signal.throwIfAborted();
      const match = matches.get(row.op_id);
      if (!match?.candidate) continue;
      const closing = readClosing(row, market, match.fixture);
      if (closing === null) counts.invalidRows++;
      if (!closing) continue;
      const { fixtureId } = match.candidate;
      if (!offered.has(fixtureId)) offered.set(fixtureId, new Set());
      offered.get(fixtureId).add(market.market);
      if (apply) {
        const prices = await store.saveFootballCharts(match.candidate, match.fixture, closing);
        if (prices) counts.captures++;
        counts.prices += prices;
      }
    }
  }

  const after = apply ? await store.requiredMarketCoverage(fixtureIds, requiredMarkets) : {
    incomplete: before.incomplete.map(({ fixtureId, primaTipsId, missingMarkets }) => ({
      fixtureId, primaTipsId,
      missingMarkets: missingMarkets.filter((market) => !offered.get(fixtureId)?.has(market)),
    })).filter(({ missingMarkets }) => missingMarkets.length),
  };
  const missingHandicapZero = ({ incomplete }) =>
    incomplete.filter(({ missingMarkets }) => missingMarkets.includes('asian_handicap')).length;
  const handicapZero = counts.matched - missingHandicapZero(after);
  return {
    ...counts, unmatched: unmatchedFixtures.length,
    handicapZero, newHandicapZero: missingHandicapZero(before) - missingHandicapZero(after),
    complete: counts.matched - after.incomplete.length, incomplete: after.incomplete, unmatchedFixtures,
  };
}

export async function backfillFootballChartsSample(store, signal, options) {
  const directory = await mkdtemp(join(tmpdir(), 'odds-football-charts-'));
  try {
    const archive = join(directory, 'sample.zip');
    const response = await fetch(sampleUrl, { signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]) });
    if (!response.ok || !response.body) throw new Error(`Football Charts archive HTTP ${response.status}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(archive), { signal });
    return await backfillFootballCharts(store, archive, sampleUrl, signal, options);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
