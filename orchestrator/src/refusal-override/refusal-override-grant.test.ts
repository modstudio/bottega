import { Database } from 'bun:sqlite'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { HOOK_REFUSALS } from '../../../shared/hook-refusals.ts'
import { readMachineValue, setMachineValue } from '../../../shared/machine-config.ts'
import { renderRefusal } from '../../../shared/refusal.ts'
import { applyMigrations } from '../database/migrations.ts'
import { grantHookOverride } from './refusal-override-grant.ts'
import { installOverrideRequest } from './refusal-override-pass.ts'
import { isPassableRefusalCode, PASSABLE_REFUSAL_CODES } from './refusal-override-policy.ts'

let previousMachineId: string | undefined
beforeAll(() => {
  previousMachineId = String(readMachineValue('machine.id') ?? '') || undefined
  setMachineValue('machine.id', '01990000-0000-7000-8000-0000000000aa')
})
// The identity is process-wide; a later file's fixtures captured the earlier one at import.
afterAll(() => {
  if (previousMachineId) setMachineValue('machine.id', previousMachineId)
})
afterEach(() => installOverrideRequest(null))

function store(): Database {
  const database = new Database(':memory:')
  database.exec('PRAGMA foreign_keys=ON')
  applyMigrations(database)
  database.query("INSERT INTO schema_meta (key,value) VALUES ('machine_id','machine-record')").run()
  return database
}

const passable = HOOK_REFUSALS.filter((entry) => entry.policy !== 'never')

test('every passable registry code is a passable refusal code and no never code is', () => {
  for (const entry of HOOK_REFUSALS)
    expect(isPassableRefusalCode(entry.code)).toBe(entry.policy !== 'never')
  expect(PASSABLE_REFUSAL_CODES).toContain('hook.delegation-blocked')
})

test('a hook code with the entry records one accepted row for its subject', () => {
  for (const entry of passable) {
    const database = store()
    installOverrideRequest({
      code: entry.code as never,
      reason: 'it does not apply',
      type: entry.policy === 'user-only' ? 'user' : 'bypass',
      rulingId: null,
    })
    const result = grantHookOverride(
      { code: entry.code, subjectKind: entry.subjectKind!, subjectId: 'x' },
      database,
    )
    expect(result).toEqual({ granted: true })
    expect(
      database.query('SELECT code,subject_kind,subject_id,disposition FROM refusal_override').all(),
    ).toEqual([
      {
        code: entry.code,
        subject_kind: entry.subjectKind,
        subject_id: 'x',
        disposition: 'accepted',
      },
    ])
  }
})

test('a hook code without the entry refuses with the entry form and records nothing', () => {
  for (const entry of passable) {
    const database = store()
    const result = grantHookOverride(
      { code: entry.code, subjectKind: entry.subjectKind!, subjectId: 'x' },
      database,
    )
    expect(result.granted).toBe(false)
    if (result.granted) continue
    const text = renderRefusal(result.refusal)
    expect(text).toContain(`refusal: ${entry.code}`)
    expect(text).toContain(`--override ${entry.code} --reason`)
    expect(text).toContain('override grant --code')
    expect(database.query('SELECT COUNT(*) n FROM refusal_override').get()).toEqual({ n: 0 })
  }
})

test('a non-hook code is refused with the remedy to pass it on its own verb', () => {
  const result = grantHookOverride(
    { code: 'task.possible-duplicate', subjectKind: 'task', subjectId: 'x' },
    store(),
  )
  expect(result.granted).toBe(false)
  if (!result.granted)
    expect(renderRefusal(result.refusal)).toContain('pass it on the verb that raised it')
})

test('a never hook code is refused with its recorded reason and no override form', () => {
  const entry = HOOK_REFUSALS.find((candidate) => candidate.code === 'hook.attribution-refused')!
  const never = grantHookOverride({ code: entry.code, subjectKind: 'x', subjectId: 'x' }, store())
  expect(never.granted).toBe(false)
  if (never.granted) return
  const text = renderRefusal(never.refusal)
  expect(text).toContain('it is never passed by an override')
  expect(text).toContain(entry.reason!)
  expect(text).not.toContain('--override hook.attribution-refused')
})

test('a wrong subject kind is refused', () => {
  const wrong = grantHookOverride(
    { code: 'hook.main-checkout-guard', subjectKind: 'branch', subjectId: 'x' },
    store(),
  )
  expect(wrong.granted).toBe(false)
})

test('the entry form shell-quotes a subject id with a space and a quote', () => {
  const result = grantHookOverride(
    { code: 'hook.main-checkout-guard', subjectKind: 'checkout', subjectId: "/my repo/it's" },
    store(),
  )
  expect(result.granted).toBe(false)
  if (!result.granted)
    expect(renderRefusal(result.refusal)).toContain(`--subject-id '/my repo/it'\\''s'`)
})
