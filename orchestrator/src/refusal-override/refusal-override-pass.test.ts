import { Database } from 'bun:sqlite'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { readMachineValue, setMachineValue } from '../../../shared/machine-config.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { installResolvedOverrideRequest } from '../../test/override-install.ts'
import { closeDatabaseForFixture, db, fenceStoreAfterCheckoutMove } from '../database/db.ts'
import { applyMigrations } from '../database/migrations.ts'
import { overrideRule } from './override-rule.ts'
import type { FeedbackNotePort } from './refusal-override-feedback.ts'
import {
  applyOverrideFlags,
  installOverrideRequest,
  passRefusal,
  recordRequestedPass,
} from './refusal-override-pass.ts'
import {
  decideRefusalPass,
  overrideRemedy,
  PASSABLE_REFUSAL_CODES,
  unknownCodeRefusal,
} from './refusal-override-policy.ts'
import {
  buildOverrideRequest,
  type OverrideRequest,
  overrideFlagsRefusal,
} from './refusal-override-request.ts'
import { readStoredPermissionLists } from './refusal-override-rules.ts'
import { findUnspentRefusalOverride } from './refusal-override-spend.ts'

const USER_ONLY = 'database.runs-in-flight'
const BYPASSABLE = 'pull-request.triage-incomplete'
const UNDECLARED = 'dispatch.unbound-run'
const subject = { kind: 'branch', id: 'fixture:DEV-1@tip' }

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
  applyMigrations(database)
  // The ruling fixture needs no cursor, so the store does not enforce one.
  database.exec('PRAGMA foreign_keys=OFF')
  database.query("INSERT INTO schema_meta (key,value) VALUES ('machine_id','machine-record')").run()
  return database
}

/** Seeds one run question in the test store and returns its record id. */
function seedQuestion(
  number: number,
  over: {
    answerer?: string | null
    answer?: string | null
    overturned?: boolean
    boundTo?: string
  } = {},
): string {
  const recordId = newRecordId()
  const answered = over.answer !== null
  db()
    .query(
      `INSERT INTO question (record_id,number,run_record_id,asked_at,question,answered_at,answer,answerer_kind,overturned_at,answer_override_code)
       VALUES (?,?,?,'2026-09-01','Q?',?,?,?,?,?)`,
    )
    .run(
      recordId,
      number,
      addRun({ agent: 'codex', job: 'file-question', status: 'asking' }),
      answered ? '2026-09-01' : null,
      answered ? 'yes' : null,
      over.answerer === undefined ? 'operator' : over.answerer,
      over.overturned ? '2026-09-02' : null,
      over.boundTo ?? null,
    )
  return recordId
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
  installResolvedOverrideRequest(request())
  expect(passRefusal(BYPASSABLE, subject, database)).toBe(true)
  expect(rows(database)).toEqual([
    { code: BYPASSABLE, type: 'bypass', subject_id: subject.id, ruling_id: null },
  ])
  expect(database.query('SELECT COUNT(*) n FROM outbox').get()).toEqual({ n: 1 })
})

test('a second use of the same pass is refused and writes nothing more', () => {
  const database = store()
  installResolvedOverrideRequest(request())
  passRefusal(BYPASSABLE, subject, database)
  expect(() => passRefusal(BYPASSABLE, { kind: 'branch', id: 'other' }, database)).toThrow(
    /refusal: refusal-override\.pass-spent[\s\S]*cleared by:/,
  )
  expect(rows(database)).toHaveLength(1)
})

test('no request, or a request for another code, leaves the refusal standing', () => {
  const database = store()
  expect(passRefusal(BYPASSABLE, subject, database)).toBe(false)
  installResolvedOverrideRequest(request({ code: UNDECLARED }))
  expect(passRefusal(BYPASSABLE, subject, database)).toBe(false)
  expect(rows(database)).toEqual([])
})

test('allow lets an agent pass, ask refuses it and lets the user pass, deny refuses both', () => {
  const decide = (type: 'user' | 'bypass', actors: 'allow' | 'ask' | 'deny') =>
    decideRefusalPass({ code: UNDECLARED, type, actors })
  expect(decide('bypass', 'allow').pass).toBe(true)
  expect(decide('user', 'allow').pass).toBe(true)
  const asked = decide('bypass', 'ask')
  expect(asked.pass).toBe(false)
  if (!asked.pass) expect(asked.refusal.code).toBe('refusal-override.agent-refused')
  expect(decide('user', 'ask').pass).toBe(true)
  for (const type of ['user', 'bypass'] as const) {
    const denied = decide(type, 'deny')
    expect(denied.pass).toBe(false)
    if (!denied.pass) {
      expect(denied.refusal.code).toBe('refusal-override.denied')
      expect(
        denied.refusal.remedies[0]?.kind === 'edit' ? denied.refusal.remedies[0].text : '',
      ).toContain(
        `machine settings permission remove --user --list deny --rule 'Override(${UNDECLARED})'`,
      )
    }
  }
})

test('a stored deny rule refuses an override that reaches the pass and records nothing', () => {
  const database = store()
  installResolvedOverrideRequest(request(), { actors: 'deny' })
  expect(() => passRefusal(BYPASSABLE, subject, database)).toThrow(
    /refusal: refusal-override\.denied/,
  )
  expect(rows(database)).toEqual([])
})

test.each([
  'session.adopt-owner-unproven',
  'agent.capacity-loss',
  'database.runs-in-flight',
  'release.migration-set-unreadable',
] as const)(
  '%s is ask by default: an agent override is refused and records nothing, a user override passes',
  (code) => {
    const database = store()
    installResolvedOverrideRequest(request({ code }))
    expect(() => passRefusal(code, subject, database)).toThrow(
      /refusal: refusal-override\.agent-refused/,
    )
    expect(rows(database)).toEqual([])
    installResolvedOverrideRequest(request({ code, type: 'user', rulingId: newRecordId() }))
    expect(passRefusal(code, subject, database)).toBe(true)
    expect(rows(database)).toHaveLength(1)
  },
)

test('a user override passes an ask refusal, and a ruling passes exactly one refusal', () => {
  const database = store()
  installResolvedOverrideRequest(request({ code: USER_ONLY, type: 'user', rulingId: 'ruling-1' }))
  expect(passRefusal(USER_ONLY, subject, database)).toBe(true)
  installResolvedOverrideRequest(request({ code: BYPASSABLE, type: 'user', rulingId: 'ruling-1' }))
  expect(() => passRefusal(BYPASSABLE, subject, database)).toThrow(
    /refusal: refusal-override\.ruling-spent/,
  )
  expect(rows(database)).toHaveLength(1)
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

test('a reason that resembles a secret is refused before any request exists', () => {
  expect(
    overrideFlagsRefusal({
      override: BYPASSABLE,
      reason: 'token=ghp_123456789012345678901234567890123456',
    })?.code,
  ).toBe('refusal-override.reason-secret-shaped')
})

test('a request without a ruling is an agent bypass', async () => {
  expect(await buildOverrideRequest(store(), { override: BYPASSABLE, reason: ' why ' })).toEqual({
    code: BYPASSABLE,
    reason: 'why',
    type: 'bypass',
    disposition: 'accepted',
    rulingId: null,
  })
})

test('a reason without an override is refused at the edge, with the remedy', () => {
  const refused = overrideFlagsRefusal({ reason: 'why' })
  expect(refused?.code).toBe('refusal-override.reason-without-override')
  expect(refused?.condition).toBe(
    'refusing --reason without --override: the reason belongs to the refusal named by --override',
  )
  expect(refused?.remedies).toEqual([
    {
      kind: 'edit',
      text: 'rerun with --override <code> --reason <why>, or drop --reason',
    },
  ])
})

test('an invocation without override flags clears a pass installed earlier', async () => {
  installResolvedOverrideRequest(request())
  await applyOverrideFlags(
    {},
    () => {
      throw new Error('no flags means the store is never opened')
    },
    async () => {
      throw new Error('no flags means the rules are never read')
    },
  )
  expect(passRefusal(BYPASSABLE, subject, store())).toBe(false)
})

test('a call that is not the request opens nothing, not even a fenced store', () => {
  fenceStoreAfterCheckoutMove('test fence')
  try {
    expect(passRefusal(BYPASSABLE, subject)).toBe(false)
    installResolvedOverrideRequest(request({ code: UNDECLARED }))
    expect(passRefusal(BYPASSABLE, subject)).toBe(false)
  } finally {
    closeDatabaseForFixture()
  }
})

test('an agent override passes on allow only while the stored rules were readable', () => {
  const agentAllowed = (rulesReadable: boolean) =>
    decideRefusalPass({ code: UNDECLARED, type: 'bypass', actors: 'allow', rulesReadable })
  expect(agentAllowed(true).pass).toBe(true)
  const unreadable = agentAllowed(false)
  expect(unreadable.pass).toBe(false)
  if (!unreadable.pass) expect(unreadable.refusal.code).toBe('refusal-override.rules-unreadable')
  expect(
    decideRefusalPass({ code: UNDECLARED, type: 'user', actors: 'allow', rulesReadable: false })
      .pass,
  ).toBe(true)
})

/** One invocation end to end: the stored settings row (or its failure) through the injected reader, the resolved actors, then the pass. */
async function passThroughStoredRow(
  readRow: Parameters<typeof readStoredPermissionLists>[0],
  flags: { override: string; reason: string; ruling?: string },
  database: Database,
): Promise<boolean> {
  await applyOverrideFlags(
    flags,
    () => db(),
    () => readStoredPermissionLists(readRow),
  )
  return passRefusal(flags.override as typeof BYPASSABLE, subject, database)
}

const rowWith = (permissions: Record<string, string[]>) => async () => ({
  owner: 'o',
  row: { body: JSON.stringify({ permissions, hooks: {}, env: {}, envKeys: [] }), revision: null },
})

test('a stored row decides an override end to end: allow by default, ask and deny by rule', async () => {
  const flags = { override: BYPASSABLE, reason: 'the tier asks for more than the change needs' }
  const database = store()
  expect(await passThroughStoredRow(rowWith({}), flags, database)).toBe(true)
  expect(rows(database)).toHaveLength(1)
  await expect(
    passThroughStoredRow(rowWith({ ask: [overrideRule(BYPASSABLE)] }), flags, database),
  ).rejects.toThrow(/refusal-override\.agent-refused/)
  await expect(
    passThroughStoredRow(rowWith({ deny: [overrideRule(BYPASSABLE)] }), flags, database),
  ).rejects.toThrow(/refusal-override\.denied/)
  expect(rows(database)).toHaveLength(1)
})

test('an absent settings row is not an error: the defaults decide and an agent passes', async () => {
  const database = store()
  const flags = { override: BYPASSABLE, reason: 'the tier asks for more than the change needs' }
  expect(await passThroughStoredRow(async () => ({ owner: 'o', row: null }), flags, database)).toBe(
    true,
  )
})

test('an unreadable settings row refuses an agent override and still lets the user pass', async () => {
  const database = store()
  const unreadable = async () => {
    throw new Error('record unreachable')
  }
  const flags = { override: BYPASSABLE, reason: 'the tier asks for more than the change needs' }
  await expect(passThroughStoredRow(unreadable, flags, database)).rejects.toThrow(
    /refusal-override\.rules-unreadable/,
  )
  expect(rows(database)).toEqual([])
  const ruling = seedQuestion(81010)
  expect(await passThroughStoredRow(unreadable, { ...flags, ruling }, database)).toBe(true)
  expect(rows(database)).toHaveLength(1)
})

const lookupFor = (code: string, id: string) => ({ code, subjectKind: subject.kind, subjectId: id })

/** Seeds one unspent pass for a code and subject through the record path the grant verb uses. */
function grantPass(database: Database, code: typeof BYPASSABLE, id: string): string {
  installResolvedOverrideRequest(request({ code }))
  expect(recordRequestedPass(code, { kind: subject.kind, id }, database)).toBe(true)
  installOverrideRequest(null)
  const recordId = findUnspentRefusalOverride(database, lookupFor(code, id))
  if (recordId === null) throw new Error('the grant left no unspent pass')
  return recordId
}

test('a recorded unspent pass passes one refusal of its code and subject, then no more', () => {
  const database = store()
  grantPass(database, BYPASSABLE, subject.id)
  expect(passRefusal(BYPASSABLE, subject, database)).toBe(true)
  expect(findUnspentRefusalOverride(database, lookupFor(BYPASSABLE, subject.id))).toBeNull()
  expect(passRefusal(BYPASSABLE, subject, database)).toBe(false)
  expect(rows(database)).toHaveLength(1)
  expect(database.query('SELECT COUNT(*) n FROM refusal_override').get()).toEqual({ n: 1 })
})

test('a recorded pass for another subject or another code passes nothing', () => {
  const database = store()
  grantPass(database, BYPASSABLE, subject.id)
  expect(passRefusal(BYPASSABLE, { kind: subject.kind, id: 'other' }, database)).toBe(false)
  expect(passRefusal(BYPASSABLE, { kind: 'doc', id: subject.id }, database)).toBe(false)
  expect(passRefusal('doc.word-limit', subject, database)).toBe(false)
  expect(findUnspentRefusalOverride(database, lookupFor(BYPASSABLE, subject.id))).not.toBeNull()
})

test('an ambient request wins over a recorded pass and leaves it unspent', () => {
  const database = store()
  const seeded = grantPass(database, BYPASSABLE, subject.id)
  installResolvedOverrideRequest(request())
  expect(passRefusal(BYPASSABLE, subject, database)).toBe(true)
  installOverrideRequest(null)
  expect(rows(database)).toHaveLength(2)
  expect(findUnspentRefusalOverride(database, lookupFor(BYPASSABLE, subject.id))).toBe(seeded)
  expect(
    database.query('SELECT spent_at FROM refusal_override WHERE record_id=?').get(seeded),
  ).toEqual({ spent_at: null })
})

test('a pass the command line already used is recorded spent and leaves nothing for a later call', () => {
  const database = store()
  installResolvedOverrideRequest(request())
  expect(passRefusal(BYPASSABLE, subject, database)).toBe(true)
  installOverrideRequest(null)
  expect(rows(database)).toHaveLength(1)
  expect(findUnspentRefusalOverride(database, lookupFor(BYPASSABLE, subject.id))).toBeNull()
  expect(passRefusal(BYPASSABLE, subject, database)).toBe(false)
})

test('a worker-classified caller never spends a recorded pass', () => {
  // A store under the OS temporary root lifts the restriction, so the worker runs where it is real.
  const script = `
    import { Database } from 'bun:sqlite'
    import { applyMigrations } from ${JSON.stringify(resolve(import.meta.dir, '../database/migrations.ts'))}
    import { passRefusal } from ${JSON.stringify(resolve(import.meta.dir, './refusal-override-pass.ts'))}
    const database = new Database(':memory:')
    applyMigrations(database)
    database.exec('PRAGMA foreign_keys=OFF')
    database.query("INSERT INTO refusal_override (record_id,code,type,subject_kind,subject_id,reason,disposition,at) VALUES ('r1',?,'bypass',?,?,'seed','accepted','2026-01-01')").run(${JSON.stringify(BYPASSABLE)}, ${JSON.stringify(subject.kind)}, ${JSON.stringify(subject.id)})
    const passed = passRefusal(${JSON.stringify(BYPASSABLE)}, ${JSON.stringify(subject)}, database)
    const unspent = database.query('SELECT COUNT(*) n FROM refusal_override WHERE spent_at IS NULL').get()
    console.log(JSON.stringify({ passed, unspent }))
  `
  const run = spawnSync(process.execPath, ['--no-env-file', '-e', script], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      BOTTEGA_DEPTH: '1',
      BOTTEGA_ORCHESTRATOR_DB: resolve(process.cwd(), 'worker-guard-probe.db'),
    },
  })
  expect(run.stdout.trim().split('\n').at(-1)).toBe(
    JSON.stringify({ passed: false, unspent: { n: 1 } }),
  )
})

test('a remedy that names its subject carries both the argv and the carrier form', () => {
  const text = overrideRemedy('doc.word-limit', { kind: 'doc', id: 'project/p/a' }).text
  expect(text).toContain('--override doc.word-limit --reason')
  expect(text).toContain(
    "override grant --code doc.word-limit --subject-kind doc --subject-id 'project/p/a', then retry the call",
  )
  expect(overrideRemedy('doc.word-limit').text).not.toContain('override grant')
})

const askFor = async (ruling: string) =>
  buildOverrideRequest(db(), { override: USER_ONLY, reason: 'user confirmed', ruling })

test('a ruling proves a user override only when the user answered it', async () => {
  const id = seedQuestion(81001)
  expect(await askFor(id)).toMatchObject({ type: 'user', rulingId: id })
})

test('a ruling bound to one override code passes that code and fails another', async () => {
  const id = seedQuestion(81010, { boundTo: USER_ONLY })
  expect(await askFor(id)).toMatchObject({ type: 'user', rulingId: id })
  await expect(
    buildOverrideRequest(db(), { override: BYPASSABLE, reason: 'user confirmed', ruling: id }),
  ).rejects.toThrow(/refusal-override\.ruling-bound-elsewhere/)
})

test('an unbound ruling passes any code, as before', async () => {
  const id = seedQuestion(81011)
  expect(
    await buildOverrideRequest(db(), {
      override: BYPASSABLE,
      reason: 'user confirmed',
      ruling: id,
    }),
  ).toMatchObject({ type: 'user', rulingId: id })
})

test('a ruling that names no question is refused', async () => {
  await expect(askFor(newRecordId())).rejects.toThrow(/refusal-override\.ruling-unproven/)
  await expect(askFor('not-a-question')).rejects.toThrow(/refusal-override\.ruling-unproven/)
})

test('a question with no answer is refused', async () => {
  await expect(askFor(seedQuestion(81003, { answer: null, answerer: null }))).rejects.toThrow(
    /has no answer yet/,
  )
})

test('an overturned ruling is refused', async () => {
  await expect(askFor(seedQuestion(81004, { overturned: true }))).rejects.toThrow(/was overturned/)
})

test('a question the user did not answer is refused', async () => {
  await expect(askFor(seedQuestion(81002, { answerer: 'agent' }))).rejects.toThrow(
    /the user did not answer it/,
  )
})

test('a question number resolves through the identity owner, and an unplaced number is refused', async () => {
  const id = seedQuestion(81005)
  expect(await askFor('81005')).toMatchObject({ rulingId: id })
  await expect(askFor('81999')).rejects.toThrow(/refusal-override\.ruling-unproven/)
})

test('a stated disposition is recorded on the row, and a user override ignores it', async () => {
  const database = store()
  const flags = { override: BYPASSABLE, reason: 'the tier is out of proportion' }
  installResolvedOverrideRequest(
    await buildOverrideRequest(database, { ...flags, disposition: 'disproportionate' }),
    { notes: { list: async () => [], file: async () => undefined } },
  )
  passRefusal(BYPASSABLE, subject, database)
  const ruling = seedQuestion(90210)
  installResolvedOverrideRequest(
    await buildOverrideRequest(db(), {
      ...flags,
      ruling,
      disposition: 'false-positive',
    }),
  )
  passRefusal(BYPASSABLE, { kind: 'branch', id: 'second' }, database)
  expect(
    database.query('SELECT type,disposition,ruling_id FROM refusal_override ORDER BY rowid').all(),
  ).toEqual([
    { type: 'bypass', disposition: 'disproportionate', ruling_id: null },
    { type: 'user', disposition: 'accepted', ruling_id: ruling },
  ])
})

test('an unknown disposition and a disposition without an override are refused at the edge', () => {
  expect(
    overrideFlagsRefusal({ override: BYPASSABLE, reason: 'why', disposition: 'nonsense' })?.code,
  ).toBe('cli.override-disposition-unknown')
  expect(overrideFlagsRefusal({ disposition: 'accepted' })?.code).toBe(
    'refusal-override.disposition-without-override',
  )
})

type NoteCall = Parameters<FeedbackNotePort['file']>[0]

function recordingNotes(listed: { label: string; text: string }[] = []) {
  const calls: NoteCall[] = []
  const port: FeedbackNotePort = {
    list: async () => listed,
    file: async (input) => {
      calls.push(input)
    },
  }
  return { calls, port }
}

/** The feedback is filed behind a dynamic import, so wait for the recorded calls within a bound. */
async function settle(calls: NoteCall[], count: number): Promise<void> {
  for (let tick = 0; tick < 200 && calls.length < count; tick += 1) await Bun.sleep(10)
  await Bun.sleep(20)
}

test('a judged-wrong bypass files one note, a repeat adds a sighting, and others file nothing', async () => {
  const database = store()
  const first = recordingNotes()
  installResolvedOverrideRequest(request({ disposition: 'false-positive' }), { notes: first.port })
  expect(passRefusal(BYPASSABLE, { kind: 'branch', id: 'one' }, database)).toBe(true)
  await settle(first.calls, 1)
  expect(first.calls).toHaveLength(1)
  expect(first.calls[0]).toMatchObject({ new: true })
  expect(first.calls[0]?.same_as).toBeUndefined()

  const second = recordingNotes([
    { label: 'N-1', text: `Refusal ${BYPASSABLE} is bypassed as false-positive by agents: x` },
  ])
  installResolvedOverrideRequest(request({ disposition: 'false-positive' }), { notes: second.port })
  passRefusal(BYPASSABLE, { kind: 'branch', id: 'two' }, database)
  await settle(second.calls, 1)
  expect(second.calls).toHaveLength(1)
  expect(second.calls[0]).toMatchObject({ same_as: 'N-1' })

  const none = recordingNotes()
  installResolvedOverrideRequest(request({ disposition: 'accepted' }), { notes: none.port })
  passRefusal(BYPASSABLE, { kind: 'branch', id: 'three' }, database)
  installResolvedOverrideRequest(
    request({ type: 'user', disposition: 'false-positive', rulingId: seedQuestion(5) }),
    { notes: none.port },
  )
  passRefusal(BYPASSABLE, { kind: 'branch', id: 'four' }, database)
  await settle(none.calls, 1)
  expect(none.calls).toHaveLength(0)
})
