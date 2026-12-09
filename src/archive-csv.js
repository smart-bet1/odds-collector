import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { basename } from 'node:path'
import { createInterface } from 'node:readline'

function csvFields(line) {
  const field = /(?:"((?:[^"]|"")*)"|([^",]*))(,|$)/y
  const result = []
  for (;;) {
    const token = field.exec(line)
    if (!token) throw new Error('Invalid CSV field')
    const [, quoted, plain, separator] = token
    result.push(quoted === undefined ? plain : quoted.replaceAll('""', '"'))
    if (!separator) return result
  }
}

export async function* csvFromZip(archive, entries, table) {
  const matches = entries.filter(entry => basename(entry) === `${table}.csv`)
  if (matches.length !== 1) throw new Error(`Expected one ${table}.csv in ${archive}`)
  const child = spawn('unzip', ['-p', archive, matches[0]], {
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
      yield Object.fromEntries(columns.map((column, index) => [column, fields[index]]))
    }
    const [exitCode] = await finished
    if (exitCode !== 0 || !columns) throw new Error(`Could not read ${table}.csv from ${archive}`)
  } finally {
    lines.close()
    if (child.exitCode === null && child.signalCode === null) child.kill()
  }
}

export function zipEntries(archive) {
  return execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8' }).trim().split(/\r?\n/)
}
