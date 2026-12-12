import { z } from 'zod';
import { createHtmlReader, priceSchema } from './html.ts';
import type { createWebStore } from './store.ts';
import type { Capture, FixtureIdentity, UpcomingOffer } from './types.ts';

const url = 'https://asianoddsportal.com/?day=week';
const competitions = new Map([
  ['England:Premier League', 'premier-league-england'],
  ['Germany:2. Bundesliga', '2-bundesliga-germany'],
]);

const primaTipsNames = new Map([
  ['AFC Bournemouth', 'Bournemouth'],
  ['Brighton & Hove Albion', 'Brighton'],
  ['Leeds United', 'Leeds Utd'],
  ['Manchester United', 'Manchester Utd'],
  ['Newcastle United', 'Newcastle Utd'],
  ['Tottenham Hotspur', 'Tottenham'],
  ['1. FC Magdeburg', 'Magdeburg'],
  ['1. FC Nürnberg', 'Nurnberg'],
  ['Arminia Bielefeld', 'Arm. Bielefeld'],
  ['1. FC Kaiserslautern', 'Kaiserslautern'],
  ['Eintracht Braunschweig', 'E. Braunschweig'],
  ['Karlsruher SC', 'Karlsruher'],
  ['Hertha BSC', 'Hertha Berlin'],
  ['SG Dynamo Dresden', 'Dynamo Dresden'],
  ['VfL Osnabrück', 'Osnabruck'],
  ['FC St. Pauli', 'Sankt Pauli'],
  ['VfL Bochum 1848', 'Bochum'],
  ['1. FC Heidenheim', 'Heidenheim'],
  ['SpVgg Greuther Fürth', 'Greuther Furth'],
  ['VfL Wolfsburg', 'Wolfsburg'],
]);

const timestamp = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
const identity = z.object({
  kickoff_utc: timestamp,
  home_team: z.string().min(1).max(128),
  away_team: z.string().min(1).max(128),
});
const decimalFields = new Set(['ah_line', 'ah_home', 'ah_away']);
const offer = z.object({
  ah_line: z.string().regex(/^-?\d+(?:\.(?:0+|(?:25|5|75)0*))?$/)
    .transform(Number).refine((value) => Number.isSafeInteger(value * 4)),
  ah_home: priceSchema,
  ah_away: priceSchema,
  ah_book: z.enum(['Bet365', 'Pinnacle']),
  odds_updated_at: timestamp,
});

export function readUpcomingHandicap(html: string, receivedAt: Date): UpcomingOffer[] {
  // Read only the pre-match collection in the public page payload, without executing its script.
  const upcoming = /\bupcoming:\$R\[\d+\]=\[(.*?)\],\w+:/s.exec(html)?.[1];
  if (upcoming === undefined) throw new Error('AsianOddsPortal upcoming structure missing');
  const records = [...upcoming.matchAll(/\$R\[\d+\]=\{id:"(mt_\d+)",([^{}]*)\}/g)];
  if (records.length !== [...upcoming.matchAll(/\$R\[\d+\]=/g)].length) {
    throw new Error('Unparsed AsianOddsPortal upcoming records');
  }

  const seen = new Set<string>();
  return records.flatMap<UpcomingOffer>(([, externalId = '', fields = '']) => {
    if (seen.has(externalId)) throw new Error('AsianOddsPortal duplicate upcoming fixture');
    seen.add(externalId);
    const raw: Record<string, unknown> = Object.fromEntries([...fields.matchAll(
      /(?:^|,)([a-z_]+):("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|null)(?=,|$)/g,
    )].map(([, key = '', value = 'null']) => [
      key,
      decimalFields.has(key) && value !== 'null' ? value : JSON.parse(value),
    ]));
    if (typeof raw.country !== 'string' || typeof raw.competition !== 'string') {
      throw new Error('AsianOddsPortal upcoming league missing');
    }
    const competition = competitions.get(`${raw.country}:${raw.competition}`);
    if (!competition) return [];
    const { kickoff_utc: kickoffAt, home_team: homeTeam, away_team: awayTeam } = identity.parse(raw);
    if (receivedAt >= kickoffAt) return [];
    const fixture = {
      externalId,
      competition,
      kickoffAt,
      homeTeam,
      awayTeam,
      sourceUrl: `${url}#fixture-${externalId}`,
    };
    const parsed = offer.safeParse(raw);
    if (!parsed.success || parsed.data.odds_updated_at > receivedAt) {
      const unpublished = [raw.ah_line, raw.ah_home, raw.ah_away, raw.ah_book].includes(null);
      return [{ ...fixture, quotes: [], rejected: !unpublished }];
    }
    const { ah_line, ah_home, ah_away, ah_book } = parsed.data;
    const line = String(ah_line);
    return [{
      ...fixture,
      bookmaker: ah_book.toLowerCase(),
      quotes: [
        { market: 'asian_handicap', line, selection: 'home', price: ah_home },
        { market: 'asian_handicap', line, selection: 'away', price: ah_away },
      ],
    }];
  });
}

export function createAsianOddsPortalProvider(fetchPage = fetch) {
  const get = createHtmlReader('AsianOddsPortal', fetchPage);
  return {
    async upcoming(signal: AbortSignal, now: () => Date) {
      return readUpcomingHandicap(await get(url, signal), now());
    },
  };
}

function fixtureKey({ competition, kickoffAt, homeTeam, awayTeam }: FixtureIdentity, names?: ReadonlyMap<string, string>) {
  return JSON.stringify([
    competition,
    kickoffAt.toISOString(),
    names?.get(homeTeam) ?? homeTeam,
    names?.get(awayTeam) ?? awayTeam,
  ]);
}

function uniqueMatches<T extends FixtureIdentity>(fixtures: T[], names?: ReadonlyMap<string, string>) {
  const byKey = new Map<string, T | null>();
  for (const fixture of fixtures) {
    const key = fixtureKey(fixture, names);
    byKey.set(key, byKey.has(key) ? null : fixture);
  }
  return byKey;
}

export async function ingestUpcomingHandicap(
  provider: ReturnType<typeof createAsianOddsPortalProvider>,
  store: Pick<ReturnType<typeof createWebStore>, 'upcomingPrimaTips' | 'saveUpcomingHandicap'>,
  jobId: string,
  signal: AbortSignal,
  now: () => Date,
) {
  const offers = await provider.upcoming(signal, now);
  const primary = uniqueMatches(await store.upcomingPrimaTips());
  const capture: Capture = { kind: 'refresh', key: `asian-odds-portal:refresh:${jobId}` };
  const counts = {
    offers: offers.filter(({ quotes }) => quotes.length === 2).length,
    rejected: offers.filter(({ rejected }) => rejected).length,
    matched: 0, readyWritten: 0, prices: 0,
  };

  for (const [key, offer] of uniqueMatches(offers, primaTipsNames)) {
    signal.throwIfAborted();
    const fixture = primary.get(key);
    if (offer?.quotes.length !== 2 || !fixture || now() >= fixture.kickoffAt) continue;
    counts.matched += 1;
    const prices = await store.saveUpcomingHandicap(offer, fixture, capture);
    counts.prices += prices;
    if (prices === 2 && fixture.hasCoreMarkets) counts.readyWritten += 1;
  }
  return counts;
}
