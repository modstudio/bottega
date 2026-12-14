import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readMachineValue, setMachineValue } from '../../../shared/machine-config.ts'
import { applyMigrations } from '../database/migrations.ts'
import { hasRefusalOverride, recordRefusalOverride } from './refusal-override.ts'
import {
  refusalOverrideReport,
  refusalOverrideWindow,
  renderRefusalOverrideReport,
} from './refusal-override-report.ts'

// An outbox entry needs a machine identity; the test preload isolates the config it lands in.
let previousMachineId: string | undefined
beforeAll(() => {
  previousMachineId = String(readMachineValue('machine.id') ?? '') || undefined
  setMachineValue('machine.id', '01990000-0000-7000-8000-0000000000aa')
})
// The identity is process-wide; a later file's fixtures captured the earlier one at import.
afterAll(() => {
  if (previousMachineId) setMachineValue('machine.id', previousMachineId)
})

function store(): Database {
  const database = new Database(':memory:')
  database.exec('PRAGMA foreign_keys=ON')
  applyMigrations(database)
  database.query("INSERT INTO schema_meta (key,value) VALUES ('machine_id','machine-record')").run()
  return database
}

const base = {
  code: 'pull-request.override-without-operator',
  type: 'user',
  who: 'session-1',
  sessionId: 'session-1',
  subjectKind: 'branch',
  subjectId: 'fixture:DEV-1@tip',
  reason: 'the reviewed risk is accepted',
  disposition: 'accepted',
} as const

test('an empty reason is refused with a remedy and leaves no record', () => {
  const database = store()
  expect(() => recordRefusalOverride(database, { ...base, reason: '  ' })).toThrow(
    /empty reason[\s\S]*refusal: refusal-override\.empty-reason[\s\S]*cleared by: rerun the override/,
  )
  expect(database.query('SELECT COUNT(*) n FROM refusal_override').get()).toEqual({ n: 0 })
  expect(database.query('SELECT COUNT(*) n FROM outbox').get()).toEqual({ n: 0 })
})

test('a passed refusal is one row and one outbox entry, and the report counts it', () => {
  const database = store()
  const id = recordRefusalOverride(database, base)
  recordRefusalOverride(database, { ...base, type: 'bypass', disposition: 'false-positive' })
  recordRefusalOverride(database, { ...base, type: 'bypass', disposition: 'false-positive' })
  expect(database.query('SELECT kind FROM outbox WHERE row_id=?').all(id)).toEqual([
    { kind: 'refusal_override' },
  ])
  const report = refusalOverrideReport(database)
  expect(report.total).toBe(3)
  expect(report.counts).toEqual([
    { code: base.code, actor: 'agent', disposition: 'false-positive', count: 2 },
    { code: base.code, actor: 'user', disposition: 'accepted', count: 1 },
  ])
  expect(renderRefusalOverrideReport(report)).toContain('3 override(s)')
  expect(renderRefusalOverrideReport(report)).toContain('agent')
})

test('a recorded override is held by its own session whatever its disposition', () => {
  const database = store()
  const query = {
    code: base.code,
    subjectKind: base.subjectKind,
    subjectId: base.subjectId,
    sessionId: base.sessionId,
  }
  expect(hasRefusalOverride(database, query)).toBe(false)
  recordRefusalOverride(database, { ...base, type: 'bypass', disposition: 'false-positive' })
  expect(hasRefusalOverride(database, query)).toBe(true)
  expect(hasRefusalOverride(database, { ...query, sessionId: 'session-2' })).toBe(false)
})

test('--since counts only rows inside the window, inclusive at the boundary', () => {
  const database = store()
  const record = (at: string, disposition: 'false-positive' | 'accepted') => {
    const id = recordRefusalOverride(database, { ...base, type: 'bypass', disposition })
    database.query('UPDATE refusal_override SET at=? WHERE record_id=?').run(at, id)
  }
  const now = Date.parse('2026-12-14T12:00:00.000Z')
  record('2026-12-07T12:00:00.000Z', 'false-positive') // exactly 7d before: inside
  record('2026-12-07T11:59:59.999Z', 'accepted') // 1 ms outside
  record('2026-12-13T00:00:00.000Z', 'accepted')
  const resolved = refusalOverrideWindow('7d', now)
  if ('refusal' in resolved) throw new Error(resolved.refusal)
  const report = refusalOverrideReport(database, resolved.window)
  expect(report.total).toBe(2)
  expect(report.window).toEqual({
    duration: '7d',
    since: '2026-12-07T12:00:00.000Z',
    until: '2026-12-14T12:00:00.000Z',
  })
  expect(report.counts.map((row) => row.disposition).sort()).toEqual(['accepted', 'false-positive'])
  expect(refusalOverrideReport(database).total).toBe(3)
  const hours = refusalOverrideWindow('24h', now)
  expect('window' in hours && hours.window.since).toBe('2026-12-13T12:00:00.000Z')
})

test('a malformed --since refuses and names the accepted forms', () => {
  for (const bad of ['', '7', '7w', '0d', '-1d', '1.5d', 'week'])
    expect(refusalOverrideWindow(bad, 0)).toMatchObject({
      refusal: expect.stringMatching(
        new RegExp(`7d or 24h.*${PLATFORM_SLUG} override report --since 7d`),
      ),
    })
})
