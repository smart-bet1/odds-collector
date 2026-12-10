import { z } from 'zod';

import { cellText, closingQuote, createHtmlReader } from './html.ts';
import type { Quote, WebFixture, WebProvider } from './types.ts';

const archive = 'https://sgodds.com/football/results-past-odds';
const competition = 'premier-league-england';
const dateSchema = z.iso.date();
const scoreSchema = z
  .string()
  .regex(/^\d+-\d+$/)
  .transform((score) => {
    const [home = '0', away = '0'] = score.split('-');
    return { home: Number(home), away: Number(away) };
  });

const markets = new Map([
  ['1X2', '1x2'],
  ['1/2 Goal', 'handicap'],
  ['Will Both Teams Score', 'btts'],
  ['Halftime-Fulltime', 'half_time_full_time'],
  ['Pick The Score', 'correct_score'],
  ['Total Goals', 'exact_goals'],
  ['Team to Score 1st Goal', 'first_team_to_score'],
  ['Total Goals Odd/Even', 'goals_odd_even'],
  ['Halftime 1X2', 'first_half_1x2'],
  ['Halftime PTS', 'first_half_correct_score'],
  ['Halftime Total Goals Odd/Even', 'first_half_goals_odd_even'],
  ['Halftime Total Goals', 'first_half_exact_goals'],
  ['Half Time Team To Score 1st Goal', 'first_half_first_team_to_score'],
  ['Half Time Will Both Teams Score', 'first_half_btts'],
]);

const months = new Map(
  ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].map(
    (month, index) => [month, String(index + 1).padStart(2, '0')],
  ),
);

function archiveDate(label: string) {
  const parts = /^(?:[A-Za-z]{3}, )?(\d{1,2}) ([A-Za-z]{3}) (\d{4})$/.exec(label);
  if (!parts) throw new Error('Unrecognized Sgodds date');
  return dateSchema.parse(
    `${parts[3]}-${months.get(parts[2] ?? '')}-${parts[1]?.padStart(2, '0')}`,
  );
}

function readFixtureRow(row: string, date: string): WebFixture {
  const link =
    /<a href="(https:\/\/sgodds\.com\/football\/results-past-odds\/[a-z\d-]+-(\d+))"[^>]*>(.*?)<\/a>/is.exec(
      row,
    );
  const names = /^(\S.*?) vs (\S.*)$/.exec(cellText(link?.[3] ?? ''));
  const score =
    /<div class="col-4 col-sm-2"><div class="row"><div class="col py-1">[^<]*<\/div><div class="col py-1">([^<]*)<\/div>/.exec(
      row,
    )?.[1];
  if (!link?.[1] || !link[2] || !names?.[1] || !names[2] || score === undefined)
    throw new Error(`Unparsed Sgodds Premier League fixture on ${date}`);
  return {
    externalId: link[2],
    sourceUrl: link[1],
    competition,
    fixtureDate: date,
    kickoffAt: null,
    homeTeam: names[1],
    awayTeam: names[2],
    score: /^\d+-\d+$/.test(score) ? scoreSchema.parse(score) : null,
    bookmaker: 'singapore-pools',
    quotePhase: 'closing',
    quotes: [],
  };
}

export function readSgoddsCalendar(html: string, date: string) {
  const dates = [];
  const fixtures = [];
  const sections = html.split(/<div class="col-12 lead font-weight-bold">([^<]+)<\/div>/g);
  for (let index = 1; index < sections.length; index += 2) {
    const currentDate = archiveDate(cellText(sections[index] ?? ''));
    dates.push(currentDate);
    if (currentDate !== date) continue;
    const rows = (sections[index + 1] ?? '').split('<div class="row border-bottom m-0">');
    for (const row of rows) {
      if (!row.startsWith('<div class="col-sm-2 py-1">English Premier</div>')) continue;
      fixtures.push(readFixtureRow(row, date));
    }
  }
  if (dates.length === 0) throw new Error('Sgodds archive dates missing');
  const next =
    /<a class="page-link" href="(https:\/\/sgodds\.com\/football\/results-past-odds\/page\/\d+)">(?:»|&raquo;)<\/a>/.exec(
      html,
    )?.[1];
  return { fixtures, oldest: dates[dates.length - 1] ?? date, next };
}

const selections = new Map([
  ['Draw', 'draw'],
  ['Yes', 'yes'],
  ['No', 'no'],
  ['Odd', 'odd'],
  ['Even', 'even'],
  ['No 1st Goal', 'no_goal'],
  ['Any Other Score', 'any_other'],
]);

function selectionFor(label: string, fixture: Pick<WebFixture, 'homeTeam' | 'awayTeam'>) {
  if (label === fixture.homeTeam) return 'home';
  if (label === fixture.awayTeam) return 'away';
  if (/^(?:\d+(?:-\d+|\+)?|[HDA]-[HDA])$/.test(label)) return label.toLowerCase();
  const selection = selections.get(label);
  if (!selection) throw new Error(`Unknown Sgodds selection: ${label}`);
  return selection;
}

function readHandicapLine(labels: string[], homeTeam: string) {
  const line = labels.find((label) => label.startsWith(`${homeTeam} `))?.slice(homeTeam.length + 1);
  if (!line || !/^[+-]\d+(?:\.\d+)?$/.test(line)) throw new Error('Invalid Sgodds handicap line');
  return String(Number(line));
}

function matchingTotal(label: string, line: string) {
  if (label === `Over ${line}`) return 'over';
  if (label === `Under ${line}`) return 'under';
  throw new Error(`Unknown Sgodds total selection: ${label}`);
}

function readMarketQuotes(heading: string, section: string, fixture: WebFixture): Quote[] {
  const total = /^(Halftime )?Total Goals Over\/Under (\d+(?:\.\d+)?)$/.exec(heading);
  let market = markets.get(heading);
  if (total) market = total[1] ? 'first_half_totals' : 'totals';
  if (!market) return [];
  const options = section.split(
    /<div class="col-4 border-right table-active py-1 text-center">((?:(?!<\/div>)[\s\S])*)<\/div>/g,
  );
  const labels = options.filter((_, position) => position % 2 === 1).map(cellText);
  if (labels.length === 0) throw new Error(`Missing Sgodds closing quotes for ${heading}`);
  const line =
    market === 'handicap' ? readHandicapLine(labels, fixture.homeTeam) : (total?.[2] ?? '');
  return labels.flatMap((label, index) => {
    const row = options[index * 2 + 2] ?? '';
    const close = /<div class="col-2 font-weight-bold py-1[^"]*">([^<]*)<\/div>/.exec(row)?.[1];
    if (close === undefined)
      throw new Error(`Missing Sgodds closing price for ${heading}: ${label}`);
    const price = closingQuote(close);
    if (!price) return [];
    const team = market === 'handicap' ? label.replace(/ [+-]\d+(?:\.\d+)?$/, '') : label;
    const selection = total ? matchingTotal(label, line) : selectionFor(team, fixture);
    return [{ market, line, selection, price }];
  });
}

export function readSgoddsQuotes(html: string, fixture: WebFixture) {
  const title = /<h1 class="mt-1">(.*?)<small class="text-muted">\(([^<]+)\)<\/small><\/h1>/s.exec(
    html,
  );
  if (
    !title?.[2] ||
    cellText(title[1] ?? '') !== `${fixture.homeTeam} vs ${fixture.awayTeam}` ||
    archiveDate(title[2]) !== fixture.fixtureDate
  )
    throw new Error(`Sgodds fixture mismatch: ${fixture.externalId}`);
  if (!fixture.score) return [];
  const quotes = [];
  const sections = html.split(/<div class="col border font-weight-bold py-1">(.*?)<\/div>/gs);
  for (let index = 1; index < sections.length; index += 2) {
    const heading = cellText(sections[index] ?? '').replace(/^\d+\s*\|\s*/, '');
    quotes.push(...readMarketQuotes(heading, sections[index + 1] ?? '', fixture));
  }
  if (!quotes.some((quote) => quote.market === '1x2'))
    throw new Error(`Sgodds closing match prices missing: ${fixture.externalId}`);
  return quotes;
}

function nextPage(page: ReturnType<typeof readSgoddsCalendar>, date: string) {
  if (page.oldest < date) return;
  if (!page.next && page.oldest > date) throw new Error(`Sgodds archive does not reach ${date}`);
  return page.next;
}

export function createSgoddsProvider(fetchPage = fetch): WebProvider {
  const get = createHtmlReader('Sgodds', fetchPage);
  return {
    name: 'sgodds',
    async *fixtures(date, signal) {
      let url: string | undefined = archive;
      const seen = new Set();
      const pages = new Set();
      while (url) {
        if (pages.has(url)) throw new Error('Sgodds archive pagination loop');
        pages.add(url);
        const page = readSgoddsCalendar(await get(url, signal), date);
        for (const fixture of page.fixtures) {
          if (seen.has(fixture.externalId)) continue;
          seen.add(fixture.externalId);
          const quotes = await get(fixture.sourceUrl, signal).then((html) =>
            readSgoddsQuotes(html, fixture),
          );
          yield { ...fixture, quotes };
        }
        url = nextPage(page, date);
      }
    },
  };
}
