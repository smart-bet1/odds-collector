import { z } from 'zod';
import { createHtmlReader, priceSchema } from './html.ts';
import type { createWebStore } from './store.ts';
import type { ArchiveOffer, FixtureIdentity } from './types.ts';

const origin = 'https://asianoddsportal.com';
const leagues = new Map<string, readonly [string, string, string]>([
  ['premier-league', ['Premier League', 'England', 'premier-league-england']],
  ['2-bundesliga', ['2. Bundesliga', 'Germany', '2-bundesliga-germany']],
]);
const pageSize = 50;
const coreMarkets = ['1x2', 'totals', 'btts'];
const decimalFields = new Set(['ah_line', 'ah_home', 'ah_away']);
const archiveIdentity = z.object({
  kickoff_utc: z.iso.datetime({ offset: true }).transform((value) => new Date(value)),
  home_team: z.string().min(1).max(128),
  away_team: z.string().min(1).max(128),
  home_goals: z.number().int().nonnegative(),
  away_goals: z.number().int().nonnegative(),
});
const closingPair = z.object({
  ah_line: z.string().regex(/^-?\d+(?:\.(?:0+|(?:25|5|75)0*))?$/)
    .transform(Number).refine((value) => Number.isSafeInteger(value * 4)).nullable(),
  ah_home: priceSchema.nullable(),
  ah_away: priceSchema.nullable(),
  ah_book: z.enum(['Bet365', 'Pinnacle']).transform((name) => name.toLowerCase()).nullish(),
});

const teamAliases = new Map([
  ['1 fc heidenheim', 'heidenheim'], ['1 fc kaiserslautern', 'kaiserslautern'],
  ['1 fc koln', 'koln'], ['1 fc magdeburg', 'magdeburg'], ['1 fc nurnberg', 'nurnberg'],
  ['brighton hove albion', 'brighton'], ['brighton and hove albion', 'brighton'],
  ['fc schalke 04', 'schalke 04'], ['fc st pauli', 'sankt pauli'],
  ['hamburger sv', 'hamburger'], ['hertha bsc', 'hertha berlin'],
  ['coventry', 'coventry city'], ['fc koln', 'koln'], ['hull', 'hull city'],
  ['ipswich', 'ipswich town'], ['luton', 'luton town'],
  ['karlsruher sc', 'karlsruher'], ['sc paderborn 07', 'paderborn'],
  ['sg dynamo dresden', 'dynamo dresden'], ['spvgg greuther furth', 'greuther furth'],
  ['ssv jahn regensburg', 'jahn regensburg'], ['ssv ulm 1846', 'ulm 1846'],
  ['sv 07 elversberg', 'elversberg'], ['sv elversberg', 'elversberg'],
  ['vfl bochum 1848', 'bochum'], ['vfl osnabruck', 'osnabruck'], ['vfl wolfsburg', 'wolfsburg'],
  ['wolverhampton wanderers', 'wolverhampton'], ['wolves', 'wolverhampton'],
  ['arminia bielefeld', 'arm bielefeld'], ['darmstadt', 'darmstadt 98'],
  ['eintracht braunschweig', 'e braunschweig'], ['fortuna dusseldorf', 'f dusseldorf'],
  ['hansa', 'hansa rostock'], ['hannover', 'hannover 96'], ['leeds', 'leeds utd'],
  ['leeds united', 'leeds utd'], ['leicester', 'leicester city'],
  ['manchester united', 'manchester utd'], ['newcastle', 'newcastle utd'],
  ['newcastle united', 'newcastle utd'], ['norwich', 'norwich city'],
  ['nottingham', 'nottingham forest'], ['sheffield united', 'sheffield utd'],
  ['tottenham hotspur', 'tottenham'], ['west ham', 'west ham utd'], ['west ham united', 'west ham utd'],
]);

function teamKey(value: string) {
  const clean = value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replaceAll('ß', 'ss').replace(/[^a-z0-9]+/g, ' ').trim();
  return teamAliases.get(clean) ?? clean;
}

function uniqueFixtures<T extends FixtureIdentity>(fixtures: T[]) {
  const byKey = new Map<string, T | null>();
  for (const fixture of fixtures) {
    const key = JSON.stringify([
      fixture.competition, fixture.kickoffAt.toISOString(),
      teamKey(fixture.homeTeam), teamKey(fixture.awayTeam),
    ]);
    byKey.set(key, byKey.has(key) ? null : fixture);
  }
  return byKey;
}

function archiveUrl(slug: string, page: number) {
  return `${origin}/history/${slug}${page === 1 ? '' : `?page=${page}`}`;
}

export function readArchivePage(html: string, slug: string, page: number) {
  const league = leagues.get(slug);
  if (!league) throw new Error(`Unknown AsianOddsPortal archive league: ${slug}`);
  const [competitionName, country, competition] = league;
  const sourceUrl = archiveUrl(slug, page);
  const pagination = /(\d[\d,]*)[–-]\s*(\d[\d,]*)\s+of\s+(\d[\d,]*)\s+matches/.exec(html);
  if (!pagination) throw new Error(`AsianOddsPortal archive pagination missing: ${sourceUrl}`);
  const first = Number(pagination[1]?.replaceAll(',', ''));
  const last = Number(pagination[2]?.replaceAll(',', ''));
  const total = Number(pagination[3]?.replaceAll(',', ''));
  if (!Number.isSafeInteger(total) || last < first || first !== (page - 1) * pageSize + 1
      || last !== Math.min(page * pageSize, total)) {
    throw new Error(`AsianOddsPortal archive pagination changed: ${sourceUrl}`);
  }

  // Read only serialized fixture fields. Keep decimal tokens intact and never execute page script.
  const records = [...html.matchAll(/\{id:"(mt_\d+)",competition_id:[^{}]*\}/g)];
  if (records.length !== last - first + 1) {
    throw new Error(`AsianOddsPortal archive fixture count mismatch: ${sourceUrl}`);
  }

  const fixtures = records.map<ArchiveOffer>(([record, externalId = '']) => {
    const raw: Record<string, unknown> = Object.fromEntries([...record.matchAll(
      /(?:\{|,)([a-z_]+):("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|null)(?=[,}])/g,
    )].map(([, key = '', value = 'null']) => [
      key, decimalFields.has(key) && value !== 'null' ? value : JSON.parse(value),
    ]));
    if (raw.competition !== competitionName || raw.country !== country) {
      throw new Error(`AsianOddsPortal archive competition mismatch: ${sourceUrl}`);
    }
    const identity = archiveIdentity.parse(raw);
    const parsed = closingPair.safeParse(raw);
    const pair = parsed.data;
    const { ah_line: homeLine, ah_home: homePrice, ah_away: awayPrice } = pair ?? {};
    const line = String(homeLine);
    return {
      externalId, sourceUrl, competition,
      kickoffAt: identity.kickoff_utc,
      homeTeam: identity.home_team,
      awayTeam: identity.away_team,
      homeGoals: identity.home_goals,
      awayGoals: identity.away_goals,
      quotePhase: 'closing',
      bookmaker: pair?.ah_book ?? null,
      malformedOffer: !parsed.success,
      quotes: homeLine == null || homePrice == null || awayPrice == null ? [] : [
        { market: 'asian_handicap', line, selection: 'home', price: homePrice },
        { market: 'asian_handicap', line, selection: 'away', price: awayPrice },
      ],
    };
  });
  return { fixtures, total };
}

export function createAsianOddsArchive(fetchPage = fetch) {
  const get = createHtmlReader('AsianOddsPortal', fetchPage);
  return {
    async fixtures(signal: AbortSignal) {
      const byId = new Map<string, ArchiveOffer>();
      for (const slug of leagues.keys()) {
        let pages = 1;
        let expectedTotal;
        for (let page = 1; page <= pages; page += 1) {
          const html = await get(archiveUrl(slug, page), signal);
          const { fixtures, total } = readArchivePage(html, slug, page);
          expectedTotal ??= total;
          if (total !== expectedTotal) throw new Error(`AsianOddsPortal archive changed during scan: ${slug}`);
          pages = Math.ceil(total / pageSize);
          for (const fixture of fixtures) {
            if (byId.has(fixture.externalId)) throw new Error('AsianOddsPortal duplicate archive fixture');
            byId.set(fixture.externalId, fixture);
          }
        }
      }
      return [...byId.values()];
    },
  };
}

export async function backfillAsianHandicap(
  provider: ReturnType<typeof createAsianOddsArchive>,
  store: Pick<ReturnType<typeof createWebStore>, 'primaryArchive' | 'saveAsianHandicapArchive'>,
  { start, end, apply = false, zeroOnly = false, signal }: {
    start: string; end: string; apply?: boolean; zeroOnly?: boolean; signal: AbortSignal;
  },
) {
  const sourceFixtures = await provider.fixtures(signal);
  const offers = uniqueFixtures(sourceFixtures);
  const primary = await store.primaryArchive(start, end);
  const fixtureIds = [];
  let pricesWritten = 0;
  let changedSinceRead = 0;
  for (const [key, fixture] of uniqueFixtures(primary)) {
    signal.throwIfAborted();
    const offer = offers.get(key);
    if (!fixture || offer?.quotes.length !== 2
        || (zeroOnly && offer.quotes.some(({ line }) => line !== '0'))
        || fixture.homeGoals !== offer.homeGoals || fixture.awayGoals !== offer.awayGoals
        || (!zeroOnly && !coreMarkets.every((market) => fixture.coreMarkets.includes(market)))) continue;

    if (apply) {
      const outcome = await store.saveAsianHandicapArchive(offer, fixture);
      if (!outcome.matched) {
        changedSinceRead += 1;
        continue;
      }
      pricesWritten += outcome.prices;
    }
    fixtureIds.push(fixture.fixtureId);
  }
  return {
    from: start, to: end, apply,
    totalFixtures: primary.length,
    completeFixtures: fixtureIds.length,
    incompleteFixtures: primary.length - fixtureIds.length,
    invalidOffers: sourceFixtures.filter(({ malformedOffer }) => malformedOffer).length,
    changedSinceRead, pricesWritten, fixtureIds: fixtureIds.sort(),
  };
}
