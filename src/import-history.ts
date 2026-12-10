import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'

const sources = [
  'https://www.football-charts.com/samples/fc-odds-archive-sample-germany2-2024-25.zip',
  'https://www.football-charts.com/samples/fc-odds-archive-sample-estonia-2021.zip',
]
const markets = [
  { file: 'odds_1x2', name: '1x2', outcomes: ['home', 'draw', 'away'], line: null },
  { file: 'odds_ah', name: 'asian_handicap', outcomes: ['home', 'away'], line: 0 },
  { file: 'odds_ou', name: 'total_goals', outcomes: ['over', 'under'], line: 2.5 },
  { file: 'odds_bts', name: 'btts', outcomes: ['yes', 'no'], line: null },
]

const { values } = parseArgs({
  options: {
    from: { type: 'string', default: '2021-12-08' },
    until: { type: 'string', default: '2026-12-08' },
    'output-dir': { type: 'string', default: 'data/history' },
    offline: { type: 'boolean' },
    help: { type: 'boolean' },
  },
})
if (values.help) {
  console.log('Usage: npm run import:history -- [--from YYYY-MM-DD] [--until YYYY-MM-DD] [--output-dir DIR] [--offline]')
  process.exit(0)
}

const { from, until, offline } = values
function isCalendarDate(value: string) {
  const parsed = new Date(value)
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(parsed.getTime())
    && parsed.toISOString().slice(0, 10) === value
}
if (!isCalendarDate(from) || !isCalendarDate(until) || from >= until) {
  throw new Error('Provide valid dates with --from before --until')
}

const minskDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Minsk',
  year: 'numeric', month: '2-digit', day: '2-digit' })
const outputDirectory = resolve(values['output-dir'])
const cacheDirectory = join(outputDirectory, 'cache')
mkdirSync(cacheDirectory, { recursive: true })
const staging = mkdtempSync(join(outputDirectory, '.import-'))

function csvFields(line: string) {
  const field = /(?:"((?:[^"]|"")*)"|([^",]*))(,|$)/y
  const result = []
  for (;;) {
    const token = field.exec(line)
    if (!token) throw new Error('Invalid CSV field')
    const [, quoted, plain, separator] = token
    result.push(quoted === undefined ? (plain ?? '') : quoted.replaceAll('""', '"'))
    if (!separator) return result
  }
}

async function* csvFromZip(archive: string, entries: string[], table: string): AsyncGenerator<Record<string, string>> {
  const matches = entries.filter(entry => basename(entry) === `${table}.csv`)
  const [entry] = matches
  if (entry === undefined || matches.length !== 1) throw new Error(`Expected one ${table}.csv in ${archive}`)
  const child = spawn('unzip', ['-p', archive, entry], {
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const finished = once(child, 'close')
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  try {
    let columns
    for await (const line of lines) {
      if (!line) continue
      const fields = csvFields(line.replace(/^\uFEFF/, ''))
      if (!columns) {
        columns = fields
        continue
      }
      if (fields.length !== columns.length) throw new Error(`Invalid row in ${table}.csv`)
      yield Object.fromEntries(columns.map((column, index) => [column, fields[index] ?? '']))
    }
    const [exitCode] = await finished
    if (exitCode !== 0 || !columns) throw new Error(`Could not read ${table}.csv from ${archive}`)
  } finally {
    lines.close()
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
}

function download(sourceUrl: string) {
  const name = basename(new URL(sourceUrl).pathname)
  const cached = join(cacheDirectory, name)
  if (offline) {
    if (!existsSync(cached)) throw new Error(`Missing cached archive: ${cached}`)
    return { sourceUrl, archive: cached, cached }
  }
  const incoming = join(staging, name)
  const args = ['--fail', '--silent', '--show-error', '--location', '--max-time', '30',
    '--remote-time', '--output', incoming, '--write-out', '%{http_code}']
  if (existsSync(cached)) args.push('--time-cond', cached)
  const status = execFileSync('curl', [...args, sourceUrl], { encoding: 'utf8' })
  if (status === '304') return { sourceUrl, archive: cached, cached }
  if (status !== '200') throw new Error(`Unexpected HTTP status ${status} for ${sourceUrl}`)
  return { sourceUrl, archive: incoming, cached }
}

const schema = `
  CREATE TABLE IF NOT EXISTS matches (
    match_id TEXT PRIMARY KEY,
    competition TEXT NOT NULL,
    season TEXT NOT NULL,
    home TEXT NOT NULL,
    away TEXT NOT NULL,
    home_goals INTEGER,
    away_goals INTEGER,
    kickoff_at TEXT NOT NULL,
    minsk_day TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS odds (
    match_id TEXT NOT NULL REFERENCES matches(match_id),
    market TEXT NOT NULL CHECK (market IN ('1x2', 'asian_handicap', 'total_goals', 'btts')),
    line REAL,
    bookmaker_id TEXT NOT NULL,
    bookmaker TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    source_url TEXT NOT NULL,
    outcomes_json TEXT NOT NULL CHECK (json_valid(outcomes_json)),
    PRIMARY KEY (match_id, market, bookmaker_id, recorded_at, source_url)
  ) STRICT, WITHOUT ROWID;

  CREATE VIEW IF NOT EXISTS market_coverage AS
  SELECT m.*, COUNT(DISTINCT o.market) AS market_count
  FROM matches m LEFT JOIN odds o USING (match_id)
  GROUP BY m.match_id;
`

function observationTime(value: unknown) {
  return typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ? Date.parse(value)
    : NaN
}

async function loadArchive(db: DatabaseSync, { sourceUrl, archive }: ReturnType<typeof download>) {
  const entries = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8' }).trim().split(/\r?\n/)
  const fixtures = new Map<string, number>()
  const saveMatch = db.prepare(`
    INSERT INTO matches VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(match_id) DO UPDATE SET
      competition = excluded.competition, season = excluded.season,
      home = excluded.home, away = excluded.away,
      home_goals = excluded.home_goals, away_goals = excluded.away_goals,
      kickoff_at = excluded.kickoff_at, minsk_day = excluded.minsk_day
  `)
  const saveOdds = db.prepare(`
    INSERT INTO odds VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(match_id, market, bookmaker_id, recorded_at, source_url) DO UPDATE SET
      bookmaker = excluded.bookmaker, outcomes_json = excluded.outcomes_json
  `)
  for await (const row of csvFromZip(archive, entries, 'matches')) {
    if (!row.op_id || !row.kickoff_time) continue
    const kickoff = Date.parse(`${row.match_date}T${row.kickoff_time}:00Z`)
    if (!Number.isFinite(kickoff)) throw new Error(`Invalid kickoff for match ${row.op_id}`)
    const day = minskDay.format(kickoff)
    if (day < from || day >= until) continue
    if (fixtures.has(row.op_id)) throw new Error(`Duplicate match ID ${row.op_id}`)
    fixtures.set(row.op_id, kickoff)
    saveMatch.run(row.op_id, row.league_name ?? null, row.season ?? null, row.home_team ?? null, row.away_team ?? null,
      row.home_goals ? Number(row.home_goals) : null, row.away_goals ? Number(row.away_goals) : null,
      new Date(kickoff).toISOString(), day)
  }
  if (!fixtures.size) return

  for (const market of markets) {
    for await (const row of csvFromZip(archive, entries, market.file)) {
      if (row.op_id === undefined) continue
      const kickoff = fixtures.get(row.op_id)
      const recordedAt = observationTime(row.close_at)
      if (!kickoff || !row.bookmaker_id || !row.bookmaker || !Number.isFinite(recordedAt) || recordedAt >= kickoff) continue
      if (row.scope !== undefined && row.scope !== 'ft') continue
      if (market.line !== null && (!row.line || Number(row.line) !== market.line)) continue
      const odds = Object.fromEntries(market.outcomes.map(outcome => [outcome, Number(row[`close_${outcome}`])]))
      if (!Object.values(odds).every(value => Number.isFinite(value) && value > 1)) continue
      saveOdds.run(row.op_id, market.name, market.line, row.bookmaker_id, row.bookmaker,
        new Date(recordedAt).toISOString(), sourceUrl, JSON.stringify(odds))

      const openingAt = observationTime(row.open_at)
      if (!Number.isFinite(openingAt) || openingAt >= recordedAt) continue
      const openingOdds = Object.fromEntries(market.outcomes.map(outcome => [outcome, Number(row[`open_${outcome}`])]))
      if (!Object.values(openingOdds).every(value => Number.isFinite(value) && value > 1)) continue
      saveOdds.run(row.op_id, market.name, market.line, row.bookmaker_id, row.bookmaker,
        new Date(openingAt).toISOString(), sourceUrl, JSON.stringify(openingOdds))
    }
  }
}

const database = join(outputDirectory, 'football-history.sqlite')
try {
  const archives = sources.map(download)
  const db = new DatabaseSync(database, { timeout: 5000 })
  try {
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(schema)
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const archive of archives) await loadArchive(db, archive)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    for (const { archive, cached } of archives) {
      if (archive !== cached) renameSync(archive, cached)
    }
    const coverage = db.prepare(`
      SELECT COUNT(*) AS matches, COUNT(*) FILTER (WHERE market_count = 4) AS complete,
        MIN(minsk_day) AS first_match_day, MAX(minsk_day) AS last_match_day
      FROM market_coverage WHERE minsk_day >= ? AND minsk_day < ?
    `).get(from, until)
    console.log(JSON.stringify({ database, from, until_exclusive: until, ...coverage }))
  } finally {
    db.close()
  }
} finally {
  rmSync(staging, { recursive: true, force: true })
}
