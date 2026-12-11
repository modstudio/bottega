import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { readMachineValue, setMachineValue } from '../../../shared/machine-config.ts'
import { applyMigrations } from '../database/migrations.ts'
import { recordRefusalOverride } from './refusal-override.ts'
import { findUnspentRefusalOverride, spendRefusalOverride } from './refusal-override-spend.ts'

const CODE = 'hook.main-checkout-guard'
const lookup = { code: CODE, subjectKind: 'checkout', subjectId: '/repo' }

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

const grant = (
  database: Database,
  over: Partial<Parameters<typeof recordRefusalOverride>[1]> = {},
  at = '2026-12-01T00:00:00Z',
) =>
  recordRefusalOverride(
    database,
    {
      code: CODE,
      type: 'bypass',
      who: 'session-a',
      sessionId: 'session-a',
      subjectKind: 'checkout',
      subjectId: '/repo',
      reason: 'a release from main',
      disposition: 'accepted',
      ...over,
    },
    at,
  )

test('an accepted unspent row is found, and a check without consume leaves it unspent', () => {
  const database = store()
  const id = grant(database)
  expect(findUnspentRefusalOverride(database, lookup)).toBe(id)
  expect(findUnspentRefusalOverride(database, lookup)).toBe(id)
})

test('another session finds the row, because a ruling is not bound to a session', () => {
  const database = store()
  const id = grant(database, { sessionId: 'session-b' })
  expect(spendRefusalOverride(database, lookup)).toBe(id)
})

test('a row for another subject or another code is not found', () => {
  const database = store()
  grant(database, { subjectId: '/other' })
  grant(database, { code: 'hook.delegation-blocked' })
  expect(findUnspentRefusalOverride(database, lookup)).toBeNull()
  expect(spendRefusalOverride(database, lookup)).toBeNull()
})

test('a row judged false-positive or disproportionate is a pass that is found and spent', () => {
  const database = store()
  const wrong = grant(database, { disposition: 'false-positive' }, '2026-12-01T00:00:00Z')
  const heavy = grant(database, { disposition: 'disproportionate' }, '2026-12-02T00:00:00Z')
  expect(findUnspentRefusalOverride(database, lookup)).toBe(wrong)
  expect(spendRefusalOverride(database, lookup, '2026-12-03T00:00:00Z')).toBe(wrong)
  expect(
    database.query('SELECT spent_at FROM refusal_override WHERE record_id=?').get(wrong),
  ).toEqual({ spent_at: '2026-12-03T00:00:00Z' })
  expect(spendRefusalOverride(database, lookup)).toBe(heavy)
  expect(findUnspentRefusalOverride(database, lookup)).toBeNull()
})

test('consume spends the oldest row once and queues it again for the record', () => {
  const database = store()
  const oldest = grant(database, {}, '2026-12-01T00:00:00Z')
  const newest = grant(database, {}, '2026-12-02T00:00:00Z')
  const before = database.query('SELECT COUNT(*) n FROM outbox WHERE row_id=?').get(oldest)
  expect(spendRefusalOverride(database, lookup, '2026-12-03T00:00:00Z')).toBe(oldest)
  expect(
    database.query('SELECT spent_at FROM refusal_override WHERE record_id=?').get(oldest),
  ).toEqual({
    spent_at: '2026-12-03T00:00:00Z',
  })
  const queued = database.query<{ payload: string }, [string]>(
    'SELECT payload FROM outbox WHERE row_id=? ORDER BY rowid DESC LIMIT 1',
  )
  expect(JSON.parse(queued.get(oldest)!.payload).spentAt).toBe('2026-12-03T00:00:00Z')
  expect(before).not.toBeNull()
  expect(spendRefusalOverride(database, lookup)).toBe(newest)
})

test('consume twice on one row passes once and then finds nothing', () => {
  const database = store()
  grant(database)
  expect(spendRefusalOverride(database, lookup)).not.toBeNull()
  expect(spendRefusalOverride(database, lookup)).toBeNull()
  expect(findUnspentRefusalOverride(database, lookup)).toBeNull()
})
