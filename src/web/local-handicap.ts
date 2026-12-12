import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { csvFields } from '../csv.ts';

import { localArchiveSources, localObservationPrefix } from './local-handicap-source.ts';

const sourceUrl = z.enum(Object.keys(localArchiveSources) as (keyof typeof localArchiveSources)[]);
const competitions = {
  'premier-league-england': 'Premier League',
  '2-bundesliga-germany': '2. Bundesliga',
};
const archiveTeamNames = new Map([
  ['AFC Bournemouth', 'Bournemouth'],
  ['Arminia Bielefeld', 'Arm. Bielefeld'],
  ['Braunschweig', 'E. Braunschweig'],
  ['Brighton Hove Albion', 'Brighton'],
  ['Darmstadt', 'Darmstadt 98'],
  ['Dusseldorf', 'F. Dusseldorf'],
  ['Eintracht Braunschweig', 'E. Braunschweig'],
  ['FC Koln', 'Koln'],
  ['Fortuna Dusseldorf', 'F. Dusseldorf'],
  ['Hamburger SV', 'Hamburger'],
  ['Hannover', 'Hannover 96'],
  ['Heidenheimer', 'Heidenheim'],
  ['Karlsruher SC', 'Karlsruher'],
  ['Leeds United', 'Leeds Utd'],
  ['Manchester United', 'Manchester Utd'],
  ['Newcastle United', 'Newcastle Utd'],
  ['Preuben Munster', 'Preussen Munster'],
  ['Regensburg', 'Jahn Regensburg'],
  ['SC Paderborn 07', 'Paderborn'],
  ['SV Elversberg', 'Elversberg'],
  ['SV Sandhausen', 'Sandhausen'],
  ['SV Wehen Wiesbaden', 'Wehen Wiesbaden'],
  ['Schalke', 'Schalke 04'],
  ['Sheffield United', 'Sheffield Utd'],
  ['St. Pauli', 'Sankt Pauli'],
  ['Sunderland A.F.C', 'Sunderland'],
  ['Tottenham Hotspur', 'Tottenham'],
  ['Ulm', 'Ulm 1846'],
  ['VfL Bochum', 'Bochum'],
  ['VfL Osnabruck', 'Osnabruck'],
  ['VfL Wolfsburg', 'Wolfsburg'],
  ['West Ham United', 'West Ham Utd'],
  ['Wolves', 'Wolverhampton'],
]);

const time = z.iso.datetime({ offset: true });
const nonempty = z.string().trim().min(1);
const goal = z.string().regex(/^\d{1,2}$/).transform(Number);
const candidate = z.object({
  collector_fixture_id: z.uuid(),
  competition: z.enum(['2-bundesliga-germany', 'premier-league-england']),
  season: z.string().regex(/^\d{4}\/\d{2}$/),
  kickoff_utc: time,
  home: nonempty,
  away: nonempty,
  home_goals: goal,
  away_goals: goal,
  candidate_source_urls: sourceUrl,
  local_source_match_ids: nonempty,
});
const columns = Object.keys(candidate.shape);
type Candidate = z.infer<typeof candidate>;

const price = z.number().gt(1).lt(100000).refine((value) => Number(value.toFixed(4)) === value);
const pricePair = z.strictObject({ home: price, away: price });
const archiveMatch = z.object({
  competition: nonempty, season: nonempty, kickoff_at: time, home: nonempty, away: nonempty,
  home_goals: z.number(), away_goals: z.number(),
});
const observation = z.object({
  recorded_at: time, bookmaker: nonempty, bookmaker_id: nonempty, outcomes_json: z.string(),
});

export type LocalHandicap = Omit<Candidate, 'season' | 'candidate_source_urls' | 'local_source_match_ids'> & {
  source_url: keyof typeof localArchiveSources;
  capture_key: string;
  bookmaker: string;
  quote_phase: 'closing' | null;
  home_price: number;
  away_price: number;
};

function readCandidates(csv: string) {
  const [header, ...entries] = csv.trimEnd().replace(/^\uFEFF/, '').split(/\r?\n/);
  if (!header || csvFields(header).join(',') !== columns.join(',')) {
    throw new Error('Unexpected handicap candidate CSV columns');
  }
  const fixtures = new Set<string>();
  const archived = new Set<string>();
  return entries.filter(Boolean).map((line, index) => {
    const fields = csvFields(line);
    const parsed = candidate.safeParse(Object.fromEntries(columns.map((key, i) => [key, fields[i]])));
    if (!parsed.success || fields.length !== columns.length) throw new Error(`Invalid handicap candidate on line ${index + 2}`);
    const value = parsed.data;
    const archiveId = JSON.stringify([value.candidate_source_urls, value.local_source_match_ids]);
    if (fixtures.has(value.collector_fixture_id) || archived.has(archiveId)) throw new Error(`Duplicate handicap candidate on line ${index + 2}`);
    fixtures.add(value.collector_fixture_id);
    archived.add(archiveId);
    return value;
  });
}

function sameTeam(archived: string, primary: string) {
  return archived === primary || archiveTeamNames.get(archived) === primary;
}

function isArchivedFixture(candidate: Candidate, record: unknown) {
  const parsed = archiveMatch.safeParse(record);
  if (!parsed.success) return false;
  const match = parsed.data;
  const source = localArchiveSources[candidate.candidate_source_urls];
  const season = match.season.replace(/-(?:\d{2})?(\d{2})$/, '/$1');
  return source.competition === candidate.competition && match.competition === competitions[candidate.competition] &&
    season === candidate.season && Date.parse(match.kickoff_at) === Date.parse(candidate.kickoff_utc) &&
    match.home_goals === candidate.home_goals && match.away_goals === candidate.away_goals &&
    sameTeam(match.home, candidate.home) && sameTeam(match.away, candidate.away);
}

function readPair(entries: Iterable<unknown>, kickoff: number) {
  let latest: { quote: z.infer<typeof observation>; prices: z.infer<typeof pricePair>; at: number } | undefined;
  for (const entry of entries) {
    const parsed = observation.safeParse(entry);
    if (!parsed.success) continue;
    const quote = parsed.data;
    const at = Date.parse(quote.recorded_at);
    if (!Number.isFinite(at) || at >= kickoff) continue;
    let outcomes: unknown;
    try {
      outcomes = JSON.parse(quote.outcomes_json);
    } catch {
      continue;
    }
    const prices = pricePair.safeParse(outcomes);
    if (!prices.success || (latest && (latest.at > at ||
        (latest.at === at && latest.quote.bookmaker_id <= quote.bookmaker_id)))) continue;
    latest = { quote, prices: prices.data, at };
  }
  return latest;
}

export function readLocalHandicap(csv: string, sqlite: string) {
  const candidates = readCandidates(csv);
  const db = new DatabaseSync(sqlite, { readOnly: true });
  const offers: LocalHandicap[] = [];
  const rejected: { fixtureId: string; reason: string }[] = [];
  try {
    const matches = db.prepare(`
      SELECT competition, season, kickoff_at, home, away, home_goals, away_goals
      FROM matches WHERE match_id = ?
    `);
    const odds = db.prepare(`
      SELECT bookmaker, bookmaker_id, recorded_at, outcomes_json FROM odds
      WHERE match_id = ? AND source_url = ? AND market = 'asian_handicap' AND line = 0
      ORDER BY recorded_at, bookmaker_id
    `);
    for (const candidate of candidates) {
      const { season: _season, candidate_source_urls: url, local_source_match_ids: externalId, ...match } = candidate;
      const fixtureId = match.collector_fixture_id;
      if (!isArchivedFixture(candidate, matches.get(externalId))) {
        rejected.push({ fixtureId, reason: 'archive fixture differs from candidate' });
        continue;
      }
      const pair = readPair(odds.iterate(externalId, url), Date.parse(match.kickoff_utc));
      if (!pair) {
        rejected.push({ fixtureId, reason: 'no complete pre-match handicap zero pair' });
        continue;
      }
      const { quote, prices } = pair;
      offers.push({
        ...match,
        source_url: url, bookmaker: quote.bookmaker,
        capture_key: localObservationPrefix + JSON.stringify([url, externalId, quote.bookmaker_id, quote.recorded_at]),
        quote_phase: localArchiveSources[url].phase, home_price: prices.home, away_price: prices.away,
      });
    }
  } finally {
    db.close();
  }
  return { candidates: candidates.length, offers, rejected };
}
