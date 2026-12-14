import type { Database } from 'bun:sqlite'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readMachineValue, setMachineValue } from '../../../shared/machine-config.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { installResolvedOverrideRequest } from '../../test/override-install.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import { installOverrideRequest, passRefusal } from '../refusal-override/refusal-override-pass.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import { buildOverrideRequest } from '../refusal-override/refusal-override-request.ts'
import type { Floor } from './workflow-floor.ts'
import { applyFloorDecision } from './workflow-floor-apply.ts'

const CODE = 'workflow.floor-unmet'

let previousMachineId: string | undefined
beforeAll(() => {
  previousMachineId = String(readMachineValue('machine.id') ?? '') || undefined
  setMachineValue('machine.id', '01990000-0000-7000-8000-0000000000bb')
})
// The identity is process-wide; a later file's fixtures captured the earlier one at import.
afterAll(() => {
  if (previousMachineId) setMachineValue('machine.id', previousMachineId)
})

afterEach(() => installOverrideRequest(null))

const floorDatabase = testDatabaseFixture((d) => {
  d.query("INSERT INTO schema_meta (key,value) VALUES ('machine_id','machine-record')").run()
})

const floor = (kind: Floor['kind']): Floor => ({
  kind,
  deferrable: false,
  expectedExitCode: 0,
  expectedStatus: 'active',
  requirePullRequest: false,
  operatorRuling: false,
})

const cursor = (step: string) => ({
  id: 1,
  record_id: newRecordId(),
  project: 'fixture',
  workflow_slug: 'ship-it',
  mode_slug: 'default',
  workflow_key: 'DEV-1',
  task_record_id: null,
  args: '{"key":"DEV-1"}',
  session_id: 'session-a',
  created_at: '2026-11-19T00:00:00.000Z',
  ordinal: 0,
  step_slug: step,
  state: 'running' as const,
  closed: '[]',
})

const ports = {
  reviewOwed: () => ({
    action: 'refuse' as const,
    message: 'review is owed on branch DEV-1-work: run the lenses first',
  }),
}

/** The two note cases: finish-ship-cleanup owes a command exit, open-pr owes a review. */
const cases = [
  { name: 'command-exit', step: 'finish-ship-cleanup', kind: 'command-exit' as const, note: 3434 },
  { name: 'review-owed', step: 'open-pr', kind: 'review-owed' as const, note: 3328 },
]

function close(d: Database, step: string, kind: Floor['kind']) {
  return applyFloorDecision(
    cursor(step),
    [floor(kind)],
    { slug: step, jobs: [] },
    {},
    ports,
    true,
    d,
  )
}

function seedAnswered(d: Database, number: number): string {
  const recordId = newRecordId()
  d.exec('PRAGMA foreign_keys=OFF')
  d.query(
    `INSERT INTO question (record_id,number,run_record_id,asked_at,question,answered_at,answer,answerer_kind)
     VALUES (?,?,?,'2026-09-01','Q?','2026-09-01','yes','operator')`,
  ).run(recordId, number, newRecordId())
  return recordId
}

const records = (d: Database) =>
  d.query('SELECT code,type,subject_kind,subject_id,ruling_id FROM refusal_override').all()

async function userOverride(d: Database, number: number) {
  installResolvedOverrideRequest(
    await buildOverrideRequest(d, {
      override: CODE,
      reason: 'the floor does not apply here',
      ruling: seedAnswered(d, number),
    }),
  )
}

test.each(cases)(
  'a user override closes an unmet $name floor with one record (note $note)',
  async ({ step, kind }) => {
    const d = floorDatabase()
    expect(await close(d, step, kind)).toMatchObject({ action: 'refuse' })
    await userOverride(d, 91001)
    const row = cursor(step)
    const decision = await applyFloorDecision(
      row,
      [floor(kind)],
      { slug: step, jobs: [] },
      {},
      ports,
      true,
      d,
    )
    expect(decision).toEqual({ action: 'allow', enforcement: 'floors', refs: [] })
    expect(records(d)).toEqual([
      {
        code: CODE,
        type: 'user',
        subject_kind: 'workflow-step',
        subject_id: `${row.record_id}/${step}`,
        ruling_id: expect.any(String),
      },
    ])
  },
)

test.each(cases)('a second use of the same ruling is refused for $name', async ({ step, kind }) => {
  const d = floorDatabase()
  const ruling = seedAnswered(d, 91002)
  const flags = { override: CODE, reason: 'the floor does not apply here', ruling }
  installResolvedOverrideRequest(await buildOverrideRequest(d, flags))
  await close(d, step, kind)
  installResolvedOverrideRequest(await buildOverrideRequest(d, flags))
  await expect(close(d, step, kind)).rejects.toThrow(/refusal-override\.ruling-spent/)
  expect(records(d)).toHaveLength(1)
})

test.each(cases)(
  'an agent bypass of a $name floor whose rule is ask is refused and records nothing',
  async ({ step, kind }) => {
    const d = floorDatabase()
    installResolvedOverrideRequest(
      await buildOverrideRequest(d, { override: CODE, reason: 'agent says the floor is moot' }),
      { actors: 'ask' },
    )
    await expect(close(d, step, kind)).rejects.toThrow(/refusal-override\.agent-refused/)
    expect(records(d)).toEqual([])
  },
)

test.each(cases)(
  'a $name refusal without an override names the override remedy',
  async ({ step, kind }) => {
    const decision = await close(floorDatabase(), step, kind)
    expect(decision).toMatchObject({ action: 'refuse' })
    if (decision.action === 'refuse')
      expect(decision.message).toEndWith(`\n${overrideRemedy(CODE).text}`)
    expect(decision).toMatchObject({
      message: expect.stringContaining(
        `--override ${CODE} --reason <why the refusal does not apply>`,
      ),
    })
  },
)

test('the floor-unmet pass is allowed by default and passes through the one entry', () => {
  const d = floorDatabase()
  installResolvedOverrideRequest({ code: CODE, reason: 'x', type: 'bypass', rulingId: null })
  expect(passRefusal(CODE, { kind: 'workflow-step', id: 'a/b' }, d)).toBe(true)
})

const roots = [join(import.meta.dir, '..'), join(import.meta.dir, '..', '..', '..', 'shared')]
const isTest = (name: string) => /\.(test|fixture)\.tsx?$|\.test-support\.tsx?$/.test(name)

function* productionFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') yield* productionFiles(path)
    } else if (/\.tsx?$/.test(entry.name) && !isTest(entry.name)) yield path
  }
}

test('no production file writes the retired note-only enforcement value', () => {
  const writers = roots
    .flatMap((root) => [...productionFiles(root)])
    .filter((path) => /['"`]note-only['"`]/.test(readFileSync(path, 'utf8')))
  expect(writers).toEqual([])
})
