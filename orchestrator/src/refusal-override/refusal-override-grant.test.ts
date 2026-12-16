import { Database } from 'bun:sqlite'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { HOOK_REFUSALS, hasGrantForm } from '../../../shared/hook-refusals.ts'
import { readMachineValue, setMachineValue } from '../../../shared/machine-config.ts'
import { renderRefusal } from '../../../shared/refusal.ts'
import { installResolvedOverrideRequest } from '../../test/override-install.ts'
import { applyMigrations } from '../database/migrations.ts'
import { grantHookOverride } from './refusal-override-grant.ts'
import { installOverrideRequest } from './refusal-override-pass.ts'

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

const passable = HOOK_REFUSALS.filter((entry) => hasGrantForm(entry))

test('a hook code with the entry records one accepted row for its subject', () => {
  for (const entry of passable) {
    const database = store()
    installResolvedOverrideRequest({
      code: entry.code as never,
      reason: 'it does not apply',
      type: 'bypass',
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

test('a code that is not passable is refused with the remedy to use the printed code', () => {
  const result = grantHookOverride(
    { code: 'not.a-passable-code', subjectKind: 'task', subjectId: 'x' },
    store(),
  )
  expect(result.granted).toBe(false)
  if (!result.granted) {
    const text = renderRefusal(result.refusal)
    expect(text).toContain('it is not a passable refusal')
    expect(text).toContain('rerun with --code set to the code the refusal printed')
  }
})

test('an allow non-hook code with a reason records one unspent pass for the subject', () => {
  const database = store()
  installResolvedOverrideRequest({
    code: 'doc.word-limit',
    reason: 'the document is a deliberate long form',
    type: 'bypass',
    rulingId: null,
  })
  expect(
    grantHookOverride({ code: 'doc.word-limit', subjectKind: 'doc', subjectId: 'a/_/b' }, database),
  ).toEqual({ granted: true })
  expect(
    database.query('SELECT code,subject_kind,subject_id,spent_at FROM refusal_override').all(),
  ).toEqual([{ code: 'doc.word-limit', subject_kind: 'doc', subject_id: 'a/_/b', spent_at: null }])
})

test('an ask non-hook code is refused for an agent and records nothing', () => {
  const database = store()
  installResolvedOverrideRequest({
    code: 'database.runs-in-flight',
    reason: 'an agent wants to pass it',
    type: 'bypass',
    rulingId: null,
  })
  expect(() =>
    grantHookOverride(
      { code: 'database.runs-in-flight', subjectKind: 'machine', subjectId: 'migrate' },
      database,
    ),
  ).toThrow('only the user may pass it')
  expect(database.query('SELECT COUNT(*) n FROM refusal_override').get()).toEqual({ n: 0 })
})

test('an override of a hook code with no grant form returns the deny refusal', () => {
  const database = store()
  installResolvedOverrideRequest({
    code: 'hook.attribution-refused',
    reason: 'an agent wants to pass it',
    type: 'bypass',
    rulingId: null,
  })
  expect(() =>
    grantHookOverride(
      { code: 'hook.attribution-refused', subjectKind: 'x', subjectId: 'x' },
      database,
    ),
  ).toThrow('refusal-override.denied')
  expect(database.query('SELECT COUNT(*) n FROM refusal_override').get()).toEqual({ n: 0 })
})

test('a passable non-hook code without the entry refuses with the entry form and records nothing', () => {
  const database = store()
  const result = grantHookOverride(
    { code: 'doc.word-limit', subjectKind: 'doc', subjectId: 'a/_/b' },
    database,
  )
  expect(result.granted).toBe(false)
  if (!result.granted) {
    const text = renderRefusal(result.refusal)
    expect(text).toContain('--override doc.word-limit --reason')
    expect(text).toContain('override grant --code doc.word-limit --subject-kind doc')
  }
  expect(database.query('SELECT COUNT(*) n FROM refusal_override').get()).toEqual({ n: 0 })
})

test('a grant never spends a pass an earlier grant left', () => {
  const database = store()
  installResolvedOverrideRequest({
    code: 'doc.word-limit',
    reason: 'the document is a deliberate long form',
    type: 'bypass',
    rulingId: null,
  })
  const request = { code: 'doc.word-limit', subjectKind: 'doc', subjectId: 'a/_/b' }
  expect(grantHookOverride(request, database)).toEqual({ granted: true })
  installOverrideRequest(null)
  expect(grantHookOverride(request, database).granted).toBe(false)
  expect(database.query('SELECT spent_at FROM refusal_override').all()).toEqual([
    { spent_at: null },
  ])
})

test('a hook code with no grant form is refused with its recorded reason and no override form', () => {
  const entry = HOOK_REFUSALS.find((candidate) => candidate.code === 'hook.attribution-refused')!
  const never = grantHookOverride({ code: entry.code, subjectKind: 'x', subjectId: 'x' }, store())
  expect(never.granted).toBe(false)
  if (never.granted) return
  const text = renderRefusal(never.refusal)
  expect(text).toContain('its hook has no grant form')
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

test('a grant of the triage pass is refused with the verb flag and records nothing', () => {
  const database = store()
  installResolvedOverrideRequest({
    code: 'pull-request.triage-incomplete',
    reason: 'the user accepts the unreviewed change',
    type: 'user',
    rulingId: null,
  })
  const result = grantHookOverride(
    { code: 'pull-request.triage-incomplete', subjectKind: 'pull-request', subjectId: 'b@tip' },
    database,
  )
  expect(result.granted).toBe(false)
  if (!result.granted) {
    const text = renderRefusal(result.refusal)
    expect(text).toContain('override.grant-not-hook')
    expect(text).toContain('--override pull-request.triage-incomplete')
    expect(text).toContain('pr create')
    expect(text).toContain('pr merge')
  }
  expect(database.query('SELECT 1 FROM refusal_override').all()).toEqual([])
})
