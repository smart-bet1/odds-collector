import { z } from 'zod';

import { cellText, createHtmlReader, priceSchema } from './html.ts';
import type { Quote, ReadFixtureOptions, Score, WebFixture, WebProvider } from './types.ts';

const origin = 'https://primatips.com';
const competitions = {
  'premier-league-england': { title: 'Premier League', zone: 'Europe/London' },
  '2-bundesliga-germany': { title: '2. Bundesliga', zone: 'Europe/Berlin' },
};
const competitionSchema = z.enum(['premier-league-england', '2-bundesliga-germany']);
const fixtureSchema = z.object({
  externalId: z.string().regex(/^\d+$/),
  homeTeam: z.string().min(1).max(128),
  awayTeam: z.string().min(1).max(128),
});
const shortDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
const calendarHeadingDate = new Intl.DateTimeFormat('en-US', {
  dateStyle: 'full',
  timeZone: 'UTC',
});

type CalendarFixture = { externalId: string; sourceUrl: string; competition: keyof typeof competitions; score: Score | null };
type MarketDefinition = Pick<Quote, 'market' | 'line'> & { selections: Record<string, string> };

const marketDefinitions: Readonly<Record<string, MarketDefinition>> = {
  'Standard 1X2': {
    market: '1x2',
    line: '',
    selections: { 1: 'home', X: 'draw', 2: 'away' },
  },
  'Both Teams to Score': {
    market: 'btts',
    line: '',
    selections: { BTS: 'yes', OTS: 'no' },
  },
  'Double Chance': {
    market: 'double_chance',
    line: '',
    selections: {
      '1X': 'home_or_draw',
      12: 'home_or_away',
      X2: 'away_or_draw',
    },
  },
};

function marketDefinition(title: string) {
  if (Object.hasOwn(marketDefinitions, title)) return marketDefinitions[title];
  const line = /^Over\/Under (\d+(?:\.\d+)?)$/.exec(title)?.[1];
  if (line)
    return {
      market: 'totals',
      line,
      selections: { Ovr: 'over', Und: 'under' },
    };
}

function readQuoteTable(body: string): Quote[] {
  const headings = Array.from(body.matchAll(/<th(?:\s[^>]*)?>([\s\S]*?)<\/th>/g), (cell) =>
    cellText(cell[1] ?? ''),
  );
  const title = headings[0] ?? '';
  const definition = marketDefinition(title);
  if (!definition) return [];
  const row = Array.from(body.matchAll(/<tr>([\s\S]*?)<\/tr>/g), (match) => match[1] ?? '').find(
    (match) => />Coefficient<\/span>/.test(match),
  );
  if (!row) throw new Error(`Missing coefficient row for ${title}`);
  const values = Array.from(row.matchAll(/<td class="odd\b[^>]*>([\s\S]*?)<\/td>/g), (cell) =>
    cellText(cell[1] ?? ''),
  );
  // Totals and BTTS put an empty cell between the coefficient label and the prices.
  if (values.length === headings.length && values[0] === '') values.shift();
  if (values.length !== headings.length - 1)
    throw new Error(`Invalid coefficient columns for ${title}`);
  return values.flatMap((raw, index) => {
    const selection = definition.selections[headings[index + 1] ?? ''];
    if (!selection) throw new Error(`Unknown selection for ${title}`);
    if (raw === '' || raw === '-') return [];
    return [
      {
        market: definition.market,
        line: definition.line,
        selection,
        price: priceSchema.parse(raw),
      },
    ];
  });
}

function readQuotes(html: string) {
  return Array.from(html.matchAll(/<table class="odds">([\s\S]*?)<\/table>/g), ([, body]) =>
    readQuoteTable(body ?? ''),
  ).flat();
}

function kickoffTime(date: string, localTime: string | undefined, zone: string) {
  if (!localTime || !/^\d{2}:\d{2}$/.test(localTime)) return null;
  const local = Date.parse(`${date}T${localTime}:00Z`);
  if (!Number.isFinite(local)) return null;
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const candidates = [-1, 0, 1, 2]
    .map((offset) => new Date(local - offset * 3_600_000))
    .filter((value) => {
      const parts = Object.fromEntries(
        formatter.formatToParts(value).map(({ type, value: part }) => [type, part]),
      );
      return (
        `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}` ===
        `${date}T${localTime}`
      );
    });
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

export function readCalendar(html: string, date: string, { allowUnpublished = false } = {}): CalendarFixture[] {
  const requestedDate = new Date(`${date}T00:00:00Z`);
  const label = shortDate.format(requestedDate);
  const datedTitle = html.includes(`<title>Football Tips for ${label} | PrimaTips.com</title>`);
  const todayTitle = html.includes('<title>Football Tips for Today | PrimaTips.com</title>');
  const heading = html.match(/<h1 id="dn-title">([^<]+)<\/h1>/)?.[1]?.trim();
  if (!datedTitle && !(todayTitle && heading === calendarHeadingDate.format(requestedDate))) {
    throw new Error(`PrimaTips calendar date mismatch for ${date}`);
  }
  if (!html.includes('<div class="game-head">')) {
    if (allowUnpublished && html.includes('<div class="no-data">No matches for the selected&nbsp;date!</div>')) {
      return [];
    }
    throw new Error(`PrimaTips calendar structure missing for ${date}`);
  }
  const fixtureLinks = new Set(
    Array.from(
      html.matchAll(
        /href=["'](\/tip\/[^"' ]+-(?:premier-league-england|2-bundesliga-germany)-\d+)["']/g,
      ),
      (link) => link[1],
    ),
  );
  const fixtures = new Map<string, CalendarFixture>();
  for (const entry of html.matchAll(
    /<a id="g_(\d+)" href="(\/tip\/[a-z\d-]+)" class="game">([\s\S]*?)<\/a>/g,
  )) {
    const [, externalId, path, body] = entry;
    const competition = competitionSchema.safeParse(
      path?.match(/-(premier-league-england|2-bundesliga-germany)-\d+$/)?.[1],
    );
    if (!competition.success) continue;
    if (!externalId || !path?.endsWith(`-${externalId}`) || fixtures.has(externalId)) {
      throw new Error(`Invalid or duplicate fixture identifier on ${date}`);
    }
    const fullTime = body?.match(
      /class="res rsl">\s*<span class="r">(\d{1,2})<\/span>\s*<span class="sp">-<\/span>\s*<span class="r">(\d{1,2})/,
    );
    fixtureLinks.delete(path);
    fixtures.set(externalId, {
      externalId,
      sourceUrl: new URL(path, origin).href,
      competition: competition.data,
      score: fullTime ? { home: Number(fullTime[1]), away: Number(fullTime[2]) } : null,
    });
  }
  if (fixtureLinks.size > 0) throw new Error(`Unparsed PrimaTips fixtures on ${date}`);
  return [...fixtures.values()];
}

export function readFixture(
  html: string, date: string, fixture: CalendarFixture,
  { refresh = false, now = () => new Date() }: ReadFixtureOptions = {},
): WebFixture {
  const [year, month, day] = date.split('-');
  const league = competitions[fixture.competition];
  const title = html.match(/<h1 class="game-league">([^<]+)/)?.[1]?.trim();
  if (!html.includes(`, ${day}.${month}.${year}<br`) || title !== `${league.title} -`) {
    throw new Error(`PrimaTips fixture date or competition mismatch: ${fixture.externalId}`);
  }
  const names =
    /class="team-flag-left">[\s\S]*?<h1>([^<]+)<\/h1>[\s\S]*?class="team-flag-right">[\s\S]*?<h1>([^<]+)<\/h1>/.exec(
      html,
    );
  const localTime = html.match(/\((\d{2}:\d{2})&nbsp;local time\)/)?.[1];
  const kickoffAt = kickoffTime(date, localTime, league.zone);
  const readPrematchQuotes = !refresh || (kickoffAt && kickoffAt > now() && !fixture.score);
  return {
    ...fixtureSchema.parse({
      externalId: fixture.externalId,
      homeTeam: cellText(names?.[1] ?? ''),
      awayTeam: cellText(names?.[2] ?? ''),
    }),
    sourceUrl: fixture.sourceUrl,
    competition: fixture.competition,
    fixtureDate: date,
    kickoffAt,
    score: fixture.score,
    quotes: readPrematchQuotes ? readQuotes(html) : [],
  };
}

export function createPrimaTipsProvider(fetchPage = fetch): WebProvider {
  const get = createHtmlReader('PrimaTips', fetchPage);
  return {
    name: 'primatips',
    async *fixtures(date, signal, options) {
      const listing = await get(`${origin}/tips/${date}`, signal);
      for (const fixture of readCalendar(listing, date, { allowUnpublished: options?.refresh ?? false })) {
        yield readFixture(await get(fixture.sourceUrl, signal), date, fixture, options);
      }
    },
  };
}
