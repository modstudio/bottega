import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readMachineValue, setMachineValue } from '../../../shared/machine-config.ts'
import { applyMigrations } from '../database/migrations.ts'
import { hasRefusalOverride, recordRefusalOverride } from './refusal-override.ts'
import { refusalOverrideReport, renderRefusalOverrideReport } from './refusal-override-report.ts'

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
