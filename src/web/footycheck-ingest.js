import { createHash } from 'node:crypto';
import { day } from './observation.js';

const aliases = new Map([
  ['1 fc heidenheim', 'heidenheim'], ['1 fc kaiserslautern', 'kaiserslautern'],
  ['1 fc koln', 'koln'], ['1 fc magdeburg', 'magdeburg'], ['1 fc nurnberg', 'nurnberg'],
  ['arminia bielefeld', 'arm bielefeld'], ['brighton and hove albion', 'brighton'],
  ['coventry', 'coventry city'], ['eintracht braunschweig', 'e braunschweig'],
  ['fc schalke 04', 'schalke 04'], ['fc st pauli', 'sankt pauli'], ['fortuna dusseldorf', 'f dusseldorf'],
  ['hamburger sv', 'hamburger'], ['hertha bsc', 'hertha berlin'], ['hull', 'hull city'],
  ['ipswich', 'ipswich town'], ['karlsruher sc', 'karlsruher'], ['leeds', 'leeds utd'],
  ['leeds united', 'leeds utd'], ['leicester', 'leicester city'], ['luton', 'luton town'],
  ['manchester united', 'manchester utd'], ['newcastle', 'newcastle utd'], ['newcastle united', 'newcastle utd'],
  ['norwich', 'norwich city'], ['sc paderborn 07', 'paderborn'], ['sheffield united', 'sheffield utd'],
  ['spvgg greuther furth', 'greuther furth'], ['sv darmstadt 98', 'darmstadt 98'],
  ['sv elversberg', 'elversberg'], ['tottenham hotspur', 'tottenham'], ['vfl bochum', 'bochum'],
  ['vfl osnabruck', 'osnabruck'], ['vfl wolfsburg', 'wolfsburg'], ['west ham', 'west ham utd'],
  ['west ham united', 'west ham utd'], ['wolves', 'wolverhampton'], ['wolverhampton wanderers', 'wolverhampton'],
]);

function teamKey(name) {
  const key = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replaceAll('ß', 'ss').replaceAll('&', ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
  return aliases.get(key) ?? key;
}

function fixtureKey(fixture) {
  return JSON.stringify([fixture.competition, +new Date(fixture.kickoffAt), teamKey(fixture.homeTeam), teamKey(fixture.awayTeam)]);
}

function indexFixtures(fixtures) {
  const byKey = new Map();
  for (const fixture of fixtures) {
    if (!fixture.kickoffAt) continue;
    const key = fixtureKey(fixture);
    const group = byKey.get(key) ?? [];
    group.push(fixture);
    byKey.set(key, group);
  }
  return byKey;
}

export function matchFootyCheckFixtures(candidates, fixtures) {
  const primary = indexFixtures(candidates);
  const matches = [];
  for (const [key, sources] of indexFixtures(fixtures)) {
    const targets = primary.get(key);
    if (targets?.length !== 1 || sources.length !== 1) continue;
    const [candidate] = targets;
    const [fixture] = sources;
    if (candidate.homeGoals !== (fixture.score?.home ?? null) || candidate.awayGoals !== (fixture.score?.away ?? null)) continue;
    matches.push({ candidate, fixture });
  }
  return matches;
}

export function footyCheckCoverage(candidates, snapshots, calendarDates, savedFixtures) {
  const byFixture = new Map(snapshots.map(({ candidate, snapshot }) => [candidate.fixtureId, snapshot]));
  const savedMarkets = savedFixtures && new Map(savedFixtures.map(({ fixtureId, completeMarkets }) => [fixtureId, completeMarkets]));
  const report = {};
  for (const candidate of candidates) {
    const counts = report[candidate.competition] ??= {
      fixtures: 0, fixturesOnIndexedDates: 0, completeBefore: 0, matchedWithOdds: 0, footyCheckNine: 0, addedComplete: 0, completeAfter: 0,
      handicapZeroBefore: 0, footyCheckHandicapZero: 0, addedHandicapZero: 0,
    };
    counts.fixtures += 1;
    if (candidate.kickoffAt && calendarDates.has(day(new Date(candidate.kickoffAt)))) counts.fixturesOnIndexedDates += 1;
    const completeBefore = candidate.completeMarkets.length === 4;
    if (completeBefore) counts.completeBefore += 1;
    const snapshot = byFixture.get(candidate.fixtureId);
    const added = new Set(snapshot?.quotes.map(({ market }) => market));
    const after = new Set(savedMarkets ? savedMarkets.get(candidate.fixtureId) : [...candidate.completeMarkets, ...added]);
    const hadHandicap = candidate.completeMarkets.includes('asian_handicap');
    const offersHandicap = added.has('asian_handicap');
    if (hadHandicap) counts.handicapZeroBefore += 1;
    if (offersHandicap) counts.footyCheckHandicapZero += 1;
    if (offersHandicap && !hadHandicap && after.has('asian_handicap')) counts.addedHandicapZero += 1;
    if (snapshot) counts.matchedWithOdds += 1;
    if (added.size === 4) counts.footyCheckNine += 1;
    if (after.size !== 4) continue;
    counts.completeAfter += 1;
    if (!completeBefore) counts.addedComplete += 1;
  }
  return report;
}

export async function collectFootyCheck(provider, store, from, to, { signal, dryRun = false } = {}) {
  const candidates = await store.footyCheckFixtures(from, to);
  const calendarDates = candidates.length ? await provider.calendarDates(signal) : new Set();
  const days = new Map();
  for (const candidate of candidates) {
    if (!candidate.kickoffAt) continue;
    const date = day(new Date(candidate.kickoffAt));
    if (!calendarDates.has(date)) continue;
    const list = days.get(date) ?? [];
    list.push(candidate);
    days.set(date, list);
  }
  const snapshots = [];
  let savedPrices = 0;
  for (const date of [...days.keys()].sort().reverse()) {
    signal.throwIfAborted();
    const fixtures = await provider.calendar(date, signal);
    for (const { candidate, fixture } of matchFootyCheckFixtures(days.get(date), fixtures)) {
      const snapshot = await provider.odds(fixture, signal);
      if (!snapshot) continue;
      if (!dryRun) {
        const digest = createHash('sha256').update(JSON.stringify([snapshot.kickoffAt, snapshot.bookmaker, snapshot.quotes])).digest('hex');
        const key = `footycheck:${snapshot.externalId}:${snapshot.providerObservedAt.toISOString()}:${digest}`;
        const saved = await store.saveFootyCheck(candidate, snapshot, key);
        if (!saved.matched) continue;
        savedPrices += saved.prices;
      }
      snapshots.push({ candidate, snapshot });
    }
  }
  const savedFixtures = !dryRun && snapshots.length ? await store.footyCheckFixtures(from, to) : undefined;
  return { from, to, dryRun, savedPrices, leagues: footyCheckCoverage(candidates, snapshots, calendarDates, savedFixtures) };
}
