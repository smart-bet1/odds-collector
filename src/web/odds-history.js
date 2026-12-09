import { z } from 'zod';

import { cellText, closingQuote, createHtmlReader } from './html.js';

const origin = 'https://oddshistory.io';
const competition = 'premier-league-england';
const primaTipsNames = new Map([
  ['AFC Bournemouth', 'Bournemouth'],
  ['Brighton & Hove Albion', 'Brighton'],
  ['Leeds United', 'Leeds Utd'],
  ['Manchester United', 'Manchester Utd'],
  ['Newcastle United', 'Newcastle Utd'],
  ['Tottenham Hotspur', 'Tottenham'],
]);
const verifiedKickoffLinks = new Map([
  ['2026-11-29-everton-vs-liverpool', {
    primaTipsId: '957590',
    primaTipsKickoff: '2026-11-29T12:00:00Z',
    oddsHistoryKickoff: '2026-11-29T12:05:00Z',
  }],
  ['2026-12-05-manchester-united-vs-coventry-city', {
    primaTipsId: '958441',
    primaTipsKickoff: '2026-12-05T15:00:00Z',
    oddsHistoryKickoff: '2026-12-05T16:00:00Z',
  }],
]);
export const verifiedOddsHistoryIds = Object.fromEntries(
  Array.from(verifiedKickoffLinks, ([oddsHistoryId, { primaTipsId }]) => [primaTipsId, oddsHistoryId]),
);

const monthFormat = new Intl.DateTimeFormat('en-US', {
  month: 'long',
  timeZone: 'UTC',
});
const fixtureSchema = z.object({
  kickoffAt: z.iso.datetime({ offset: true }).transform((value) => new Date(value)),
  homeTeam: z.string().min(1).max(128),
  awayTeam: z.string().min(1).max(128),
});

const markets = [
  {
    heading: 'Asian handicap',
    market: 'asian_handicap',
    selections: ['home', 'away'],
  },
  { heading: 'Over / Under', market: 'totals', selections: ['over', 'under'] },
  {
    heading: '1X2 (match result)',
    market: '1x2',
    selections: ['home', 'draw', 'away'],
  },
];

export function readOddsHistoryCalendar(html, date) {
  const month = monthFormat.format(new Date(date));
  if (
    !html.includes(
      `<title>Premier League closing odds – ${month} ${date.slice(0, 4)} results (Pinnacle)</title>`,
    )
  )
    throw new Error(`Odds History archive month mismatch for ${date}`);

  const rows = new Map();
  for (const [, home, away, time, path, score] of html.matchAll(
    /<tr class="m" data-h="([^"]*)" data-a="([^"]*)"><td[^>]*><time datetime="([^"]+)"[^>]*>[^<]*<\/time><\/td><td class="teams"><a href="\.\.\/(match\/[a-z0-9-]+)"[^>]*>.*?<\/a>\s*<span class="score">(\d+-\d+)<\/span>/gs,
  )) {
    if (!path?.startsWith(`match/${date}-`) || !score) continue;
    const [homeGoals, awayGoals] = score.split('-').map(Number);
    const externalId = path.slice('match/'.length);
    rows.set(externalId, {
      ...fixtureSchema.parse({
        homeTeam: cellText(home ?? ''),
        awayTeam: cellText(away ?? ''),
        kickoffAt: time,
      }),
      externalId,
      competition,
      sourceUrl: `${origin}/${path}`,
      fixtureDate: date,
      score: { home: homeGoals ?? 0, away: awayGoals ?? 0 },
      bookmaker: 'pinnacle',
      quotePhase: 'closing',
      quotes: [],
    });
  }
  const datedLinks = new Set(
    Array.from(html.matchAll(/href="\.\.\/match\/([a-z0-9-]+)"/g), (match) => match[1]).filter(
      (id) => id?.startsWith(date),
    ),
  );
  if (rows.size !== datedLinks.size) throw new Error(`Unparsed Odds History fixtures on ${date}`);
  return [...rows.values()];
}

function readClosingRow(row, market) {
  const heading = /<th[^>]*>([^<]+)<\/th>/.exec(row)?.[1] ?? '';
  const rawLine = cellText(heading).replace('−', '-');
  if (market.market !== '1x2' && !/^[+-]?\d+(?:\.\d+)?$/.test(rawLine))
    throw new Error(`Invalid Odds History line for ${market.market}`);
  const line = rawLine ? String(Number(rawLine)) : '';
  const cells = [...row.matchAll(/<td\b[^>]*>(.*?)<\/td>/gs)];
  if (cells.length !== market.selections.length)
    throw new Error(`Invalid Odds History columns for ${market.market}`);
  return market.selections.flatMap((selection, index) => {
    const closingCell = (cells[index]?.[1] ?? '').split('<div class="op">')[0] ?? '';
    const price = closingQuote(closingCell.replace(/<span\b[^>]*>.*?<\/span>/gs, ''));
    return price ? [{ market: market.market, line, selection, price }] : [];
  });
}

export function readOddsHistoryQuotes(html, fixture) {
  if (!html.includes(`rel="canonical" href="${fixture.sourceUrl}"`))
    throw new Error(`Odds History fixture mismatch: ${fixture.externalId}`);
  const tables = html.split('<h2>Closing odds</h2>')[1] ?? '';
  const quotes = [];
  let foundTable = false;
  for (const [, heading, body] of tables.matchAll(/<h3>(.*?)<\/h3>.*?<tbody>(.*?)<\/tbody>/gs)) {
    const market = markets.find((value) => heading?.startsWith(value.heading));
    if (!market || !body) continue;
    foundTable = true;
    for (const [, row] of body.matchAll(/<tr\b[^>]*>(.*?)<\/tr>/gs)) {
      quotes.push(...readClosingRow(row ?? '', market));
    }
  }
  if (!foundTable) throw new Error(`Odds History closing tables missing: ${fixture.externalId}`);
  return quotes;
}

export function createOddsHistoryProvider(fetchPage = fetch) {
  const get = createHtmlReader('Odds History', fetchPage);
  return {
    name: 'odds-history',
    async *fixtures(date, signal) {
      const url = `${origin}/league/premier-league-results-${date.slice(0, 7)}`;
      const fixtures = readOddsHistoryCalendar(await get(url, signal), date);
      for (const fixture of fixtures) {
        const quotes = readOddsHistoryQuotes(await get(fixture.sourceUrl, signal), fixture);
        yield { ...fixture, quotes };
      }
    },
  };
}

export async function ingestOddsHistoryHandicap(provider, store, date, signal) {
  const counts = { completePairs: 0, unmatched: 0, fixtures: 0, prices: 0 };
  for await (const fixture of provider.fixtures(date, signal)) {
    signal.throwIfAborted();
    const quotes = fixture.quotes.filter(
      ({ market, line }) => market === 'asian_handicap' && line === '0',
    );
    if (quotes.length !== 2 || !quotes.some(({ selection }) => selection === 'home')
      || !quotes.some(({ selection }) => selection === 'away')) continue;

    const teams = [fixture.homeTeam, fixture.awayTeam].map((team) => primaTipsNames.get(team) ?? team);
    counts.completePairs += 1;
    const verifiedLink = verifiedKickoffLinks.get(fixture.externalId);
    const { matched, prices } = await store.saveOddsHistoryHandicap({ ...fixture, quotes }, teams, verifiedLink);
    if (!matched) counts.unmatched += 1;
    counts.prices += prices;
    if (prices) counts.fixtures += 1;
  }
  signal.throwIfAborted();
  return counts;
}
