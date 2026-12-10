import { Database } from 'bun:sqlite'
import { afterEach, beforeAll, expect, test } from 'bun:test'
import { setMachineValue } from '../../../shared/machine-config.ts'
import { applyMigrations } from '../database/migrations.ts'
import { SqliteQuestionStore } from '../question-store/question-store-sqlite.ts'
import { installOverrideRequest, passRefusal } from './refusal-override-pass.ts'
import {
  decideRefusalPass,
  PASSABLE_REFUSAL_CODES,
  unknownCodeRefusal,
} from './refusal-override-policy.ts'
import {
  buildOverrideRequest,
  type OverrideRequest,
  overrideFlagsRefusal,
} from './refusal-override-request.ts'

const USER_ONLY = 'pull-request.override-without-operator'
const BYPASSABLE = 'pull-request.triage-incomplete'
const UNDECLARED = 'dispatch.unbound-run'
const subject = { kind: 'branch', id: 'fixture:DEV-1@tip' }

// An outbox entry needs a machine identity; the test preload isolates the config it lands in.
beforeAll(() => {
  setMachineValue('machine.id', '01990000-0000-7000-8000-0000000000aa')
})

function store(): Database {
  const database = new Database(':memory:')
  applyMigrations(database)
  // The ruling fixture needs no cursor, so the store does not enforce one.
  database.exec('PRAGMA foreign_keys=OFF')
  database.query("INSERT INTO schema_meta (key,value) VALUES ('machine_id','machine-record')").run()
  return database
}

function seedQuestion(
  database: Database,
  number: number,
  recordId: string,
  answerer: string | null,
  answer: string | null = 'yes',
): void {
  database
    .query(
      `INSERT INTO question
        (number,record_id,workflow_cursor_record_id,asked_at,question,asked_via,answered_at,answer,answerer_kind,workflow_step_ordinal,workflow_step_slug)
       VALUES (?,?,'cursor-1','2026-09-01','Q?','workflow','2026-09-01',?,?,1,'ship')`,
    )
    .run(number, recordId, answer, answerer)
}

const request = (over: Partial<OverrideRequest> = {}): OverrideRequest => ({
  code: BYPASSABLE,
  reason: 'the tier asks for more lenses than the change needs',
  type: 'bypass',
  rulingId: null,
  ...over,
})

const rows = (database: Database) =>
  database.query('SELECT code,type,subject_id,ruling_id FROM refusal_override').all()

afterEach(() => installOverrideRequest(null))

test('a coded refusal passes once on one subject and writes one record', () => {
  const database = store()
  installOverrideRequest(request())
  expect(passRefusal(BYPASSABLE, subject, database, 'bypassable')).toBe(true)
  expect(rows(database)).toEqual([
    { code: BYPASSABLE, type: 'bypass', subject_id: subject.id, ruling_id: null },
  ])
  expect(database.query('SELECT COUNT(*) n FROM outbox').get()).toEqual({ n: 1 })
})

test('a second use of the same pass is refused and writes nothing more', () => {
  const database = store()
  installOverrideRequest(request())
  passRefusal(BYPASSABLE, subject, database, 'bypassable')
  expect(() =>
    passRefusal(BYPASSABLE, { kind: 'branch', id: 'other' }, database, 'bypassable'),
  ).toThrow(/refusal: refusal-override\.pass-spent[\s\S]*cleared by:/)
  expect(rows(database)).toHaveLength(1)
})

test('no request, or a request for another code, leaves the refusal standing', () => {
  const database = store()
  expect(passRefusal(BYPASSABLE, subject, database, 'bypassable')).toBe(false)
  installOverrideRequest(request({ code: UNDECLARED }))
  expect(passRefusal(BYPASSABLE, subject, database, 'bypassable')).toBe(false)
  expect(rows(database)).toEqual([])
})

test('a user-only refusal refuses an agent bypass and records nothing', () => {
  const database = store()
  installOverrideRequest(request({ code: USER_ONLY }))
  expect(() => passRefusal(USER_ONLY, subject, database, 'bypassable')).toThrow(
    /refusal: refusal-override\.user-only/,
  )
  expect(rows(database)).toEqual([])
})

test('an undeclared code follows the bypass default', () => {
  const database = store()
  installOverrideRequest(request({ code: UNDECLARED }))
  expect(() => passRefusal(UNDECLARED, subject, database, 'user-only')).toThrow(/user-only/)
  expect(passRefusal(UNDECLARED, subject, database, 'bypassable')).toBe(true)
})

test('a user override passes a user-only refusal, and a ruling passes exactly one refusal', () => {
  const database = store()
  installOverrideRequest(request({ code: USER_ONLY, type: 'user', rulingId: 'ruling-1' }))
  expect(passRefusal(USER_ONLY, subject, database, 'user-only')).toBe(true)
  installOverrideRequest(request({ code: BYPASSABLE, type: 'user', rulingId: 'ruling-1' }))
  expect(() => passRefusal(BYPASSABLE, subject, database, 'user-only')).toThrow(
    /refusal: refusal-override\.ruling-spent/,
  )
  expect(rows(database)).toHaveLength(1)
})

test('the policy is a pure decision over plain values', () => {
  const base = { code: USER_ONLY, declared: undefined, bypassDefault: 'user-only' } as const
  expect(decideRefusalPass({ ...base, type: 'user' })).toEqual({ pass: true })
  expect(decideRefusalPass({ ...base, type: 'bypass' }).pass).toBe(false)
  expect(decideRefusalPass({ ...base, type: 'bypass', declared: 'bypassable' }).pass).toBe(true)
})

test('an unknown code is refused and the refusal lists the valid codes', () => {
  const refused = overrideFlagsRefusal({ override: 'no.such-code', reason: 'because' })
  expect(refused?.code).toBe('refusal-override.unknown-code')
  for (const code of PASSABLE_REFUSAL_CODES) expect(refused?.condition).toContain(code)
  expect(unknownCodeRefusal('x').condition).toContain(USER_ONLY)
})

test('the flags are validated once: override needs a reason, ruling needs an override', () => {
  expect(overrideFlagsRefusal({})).toBeNull()
  expect(overrideFlagsRefusal({ override: BYPASSABLE })?.code).toBe(
    'refusal-override.reason-required',
  )
  expect(overrideFlagsRefusal({ override: BYPASSABLE, reason: ' ' })?.code).toBe(
    'refusal-override.reason-required',
  )
  expect(overrideFlagsRefusal({ ruling: '4' })?.code).toBe(
    'refusal-override.ruling-without-override',
  )
  expect(overrideFlagsRefusal({ override: BYPASSABLE, reason: 'why' })).toBeNull()
})

test('a request without a ruling is an agent bypass', async () => {
  expect(await buildOverrideRequest(store(), { override: BYPASSABLE, reason: ' why ' })).toEqual({
    code: BYPASSABLE,
    reason: 'why',
    type: 'bypass',
    rulingId: null,
  })
})

test('a ruling proves a user override only when the user answered it', async () => {
  const database = store()
  seedQuestion(database, 1, 'rec-user', 'operator')
  seedQuestion(database, 2, 'rec-agent', 'agent')
  seedQuestion(database, 3, 'rec-open', null, null)
  const flags = { override: USER_ONLY, reason: 'user confirmed' }
  const local = new SqliteQuestionStore(database)
  expect(await buildOverrideRequest(database, { ...flags, ruling: '1' }, local)).toMatchObject({
    type: 'user',
    rulingId: 'rec-user',
  })
  expect(
    await buildOverrideRequest(database, { ...flags, ruling: 'rec-user' }, local),
  ).toMatchObject({
    rulingId: 'rec-user',
  })
  for (const ruling of ['2', '3', '99'])
    await expect(buildOverrideRequest(database, { ...flags, ruling }, local)).rejects.toThrow(
      /refusal: refusal-override\.ruling-unproven/,
    )
})
