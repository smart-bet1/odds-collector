import { z } from 'zod';
import { cellText, createHtmlReader, priceSchema } from './html.js';
import { day } from './observation.js';

const origin = 'https://footycheck.com';
const competitions = new Map([
  ['England/Premier League', 'premier-league-england'],
  ['Germany/2. Bundesliga', '2-bundesliga-germany'],
]);

const markets = [
  { title: 'match winner', market: '1x2', line: '', rows: [['Home', 'home'], ['Draw', 'draw'], ['Away', 'away']] },
  { title: 'asian handicap', market: 'asian_handicap', line: '0', rows: [[/^Home [+-]?0(?:\.0+)?$/, 'home'], [/^Away [+-]?0(?:\.0+)?$/, 'away']] },
  { title: 'goals over/under', market: 'totals', line: '2.5', rows: [['Over 2.5', 'over'], ['Under 2.5', 'under']] },
  { title: 'both teams score', market: 'btts', line: '', rows: [['Yes', 'yes'], ['No', 'no']] },
];

const attrs = (tag) => new Map(Array.from(tag.matchAll(/([\w-]+)="([^"]*)"/g), ([, key, value]) => [key, cellText(value)]));
const scoreText = /^(\d{1,2})\s*[-–]\s*(\d{1,2})$/;
const matchPath = /^\/football\/match\/[a-z\d-]+\/(\d+)\/$/;

export function parseFootyCheckCalendar(html, date) {
  if (!html.includes('id="fc-sort"')) throw new Error(`Unexpected FootyCheck calendar for ${date}`);
  const fixtures = new Map();
  for (const [anchor] of html.matchAll(/<a\b[^>]*\bclass="fc-row"[^>]*>/g)) {
    const row = attrs(anchor);
    const competition = competitions.get(`${row.get('data-country')}/${row.get('data-league')}`);
    if (!competition || !['upcoming', 'finished'].includes(row.get('data-status'))) continue;
    const id = row.get('data-fixture-id');
    const path = matchPath.exec(row.get('href'));
    const kickoff = row.get('data-kickoff');
    const homeTeam = row.get('data-home');
    const awayTeam = row.get('data-away');
    if (!path || path[1] !== id || !/^\d{10}$/.test(kickoff) || !homeTeam || !awayTeam) continue;
    const kickoffAt = new Date(Number(kickoff) * 1000);
    if (day(kickoffAt) !== date) continue;
    const result = scoreText.exec(row.get('data-score-label'));
    if (row.get('data-status') === 'finished' && !result) continue;
    const score = row.get('data-status') === 'finished' ? { home: Number(result[1]), away: Number(result[2]) } : null;
    fixtures.set(id, { externalId: id, sourceUrl: origin + path[0], fixtureDate: date, competition, homeTeam, awayTeam, kickoffAt, score });
  }
  return [...fixtures.values()];
}

function matchDetails(html, externalId, sourceUrl) {
  const header = /<section\b[^>]*data-fcgh-version="1"[^>]*>/.exec(html);
  if (!header) throw new Error(`Unexpected FootyCheck match page: ${sourceUrl}`);
  const metadata = attrs(header[0]);
  const kickoff = z.iso.datetime({ offset: true }).safeParse(metadata.get('data-kickoff'));
  if (!kickoff.success || metadata.get('data-fixture-id') !== externalId) return;
  const kickoffAt = new Date(kickoff.data);
  const status = metadata.get('data-status');
  if (status === 'FT') {
    const home = /data-fc-live-field="home-score"[^>]*>(\d+)</.exec(html);
    const away = /data-fc-live-field="away-score"[^>]*>(\d+)</.exec(html);
    if (home && away) return { kickoffAt, score: { home: Number(home[1]), away: Number(away[1]) } };
  }
  if (status === 'NS') return { kickoffAt, score: null };
}

export function parseFootyCheckOdds(html, fixture, now = new Date()) {
  const details = matchDetails(html, fixture.externalId, fixture.sourceUrl);
  if (!details || +details.kickoffAt !== +fixture.kickoffAt
    || details.score?.home !== fixture.score?.home || details.score?.away !== fixture.score?.away) return;

  const odds = /<h2>Stored odds explorer<\/h2>[\s\S]*?<span class="fcmc-badge">([^<]+)<\/span>\s*<span class="fcmc-badge">([^<]+)<\/span>/.exec(html);
  if (!odds) return;
  const bookmaker = cellText(odds[1]);
  const observed = z.iso.datetime({ offset: true }).safeParse(cellText(odds[2]));
  if (!bookmaker || !observed.success) return;
  const providerObservedAt = new Date(observed.data);
  if (providerObservedAt >= fixture.kickoffAt || providerObservedAt > now) return;

  const sections = Array.from(html.matchAll(/<article\b[^>]*data-market-name="([^"]+)"[^>]*>([\s\S]*?)<\/article>/g));
  const quotes = [];
  for (const { title, market, line, rows } of markets) {
    const offers = sections.filter(([, name, body]) => name === title && cellText(/<small>([^<]+)<\/small>/.exec(body)?.[1] ?? '') === bookmaker);
    if (offers.length !== 1) continue;
    const prices = Array.from(offers[0][2].matchAll(/<b>([^<>]+)<\/b>\s*<em>([^<>]+)<\/em>/g),
      ([, label, price]) => [cellText(label), cellText(price)]);
    const selections = rows.map(([label, selection]) => {
      const entries = prices.filter(([name]) => typeof label === 'string' ? name === label : label.test(name));
      if (entries.length !== 1) return;
      const price = priceSchema.safeParse(entries[0][1]);
      if (price.success) return { market, line, selection, price: price.data };
    });
    if (selections.every(Boolean)) quotes.push(...selections);
  }
  if (quotes.length) return { ...fixture, bookmaker, providerObservedAt, quotes };
}

async function readLegacyCalendar(html, date, get, signal) {
  const fixtures = new Map();
  for (const [, body] of html.matchAll(/<article class="card"[^>]*>([\s\S]*?)<\/article>/g)) {
    const league = /<span>([^<>]+) · ([^<>]+)<\/span>/.exec(body);
    if (!league) continue;
    const competition = competitions.get(`${cellText(league[1])}/${cellText(league[2])}`);
    const path = matchPath.exec(/<a href="([^"]+)"/.exec(body)?.[1]);
    const teams = Array.from(body.matchAll(/<strong>([^<>]+)<\/strong>/g), ([, team]) => cellText(team));
    if (!competition || !path || teams.length !== 2 || teams.some((team) => !team)) continue;
    const [urlPath, externalId] = path;
    const [homeTeam, awayTeam] = teams;
    const sourceUrl = origin + urlPath;
    const page = await get(sourceUrl, signal, { allowNotFound: true });
    const details = page && matchDetails(page, externalId, sourceUrl);
    if (details && day(details.kickoffAt) === date) {
      fixtures.set(externalId, { externalId, sourceUrl, fixtureDate: date, competition, homeTeam, awayTeam, ...details });
    }
  }
  return [...fixtures.values()];
}

export function createFootyCheckProvider(fetchPage = fetch) {
  const get = createHtmlReader('FootyCheck', fetchPage);
  let fixtureSitemap;
  return {
    async calendarDates(signal) {
      const xml = await get(`${origin}/sitemaps/sitemap-dates.xml`, signal);
      const dates = Array.from(xml.matchAll(/<loc>https:\/\/footycheck\.com\/football\/date\/(\d{4}-\d{2}-\d{2})\/<\/loc>/g), ([, date]) => date);
      if (!dates.length) throw new Error('Empty FootyCheck date sitemap');
      return new Set(dates);
    },
    async calendar(date, signal) {
      const url = `${origin}/football/date/${date}/`;
      const html = await get(url, signal);
      if (!html.includes('id="fc-sort"') && html.includes(`<link rel="canonical" href="${url}">`) && html.includes('<article class="card"')) {
        return readLegacyCalendar(html, date, get, signal);
      }
      return parseFootyCheckCalendar(html, date);
    },
    async odds(fixture, signal) {
      const html = await get(fixture.sourceUrl, signal, { allowNotFound: true });
      if (html !== undefined) return parseFootyCheckOdds(html, fixture);

      // Calendar links can use an older slug. Resolve the same fixture ID from the public sitemap.
      const month = fixture.fixtureDate.slice(0, 7);
      if (fixtureSitemap?.month !== month) {
        const xml = await get(`${origin}/sitemaps/sitemap-fixtures-${month}.xml`, signal, { allowNotFound: true });
        fixtureSitemap = { month, urls: new Map(Array.from((xml ?? '').matchAll(
          /<loc>(https:\/\/footycheck\.com\/football\/match\/[a-z\d-]+\/(\d+)\/)<\/loc>/g,
        ), ([, url, id]) => [id, url])) };
      }
      const canonical = fixtureSitemap.urls.get(fixture.externalId);
      if (!canonical || canonical === fixture.sourceUrl) return;
      const page = await get(canonical, signal, { allowNotFound: true });
      if (page !== undefined) return parseFootyCheckOdds(page, { ...fixture, sourceUrl: canonical });
    },
  };
}
