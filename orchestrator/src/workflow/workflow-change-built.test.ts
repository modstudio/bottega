import { afterEach, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { changeFixture, removeChangeFixtures } from './workflow-change-built.fixture.ts'
import { gatherChangeBuiltFact } from './workflow-dispatch-waiver-evidence.ts'
import { applyFloorDecision } from './workflow-floor-apply.ts'
import { dispatchObligationRefusal, type StepRunObligation } from './workflow-run-obligation.ts'

const start = {
  slug: 'start',
  jobs: ['implement'],
  dispatch: 'required',
  dispatchWaivedBy: ['no-ship', 'change-built'],
} satisfies StepRunObligation
const scoredRun = { number: 41, job: 'implement', terminal: true, needsVerdict: false }
const refusalFor = (input: Partial<Parameters<typeof dispatchObligationRefusal>[0]>) =>
  dispatchObligationRefusal({
    workflowKey: 'DEV-1',
    selectedFloors: [],
    metWaiverFacts: [],
    step: start,
    ...input,
  })

afterEach(removeChangeFixtures)

test.each([
  ['no run', []],
  ['a scored run that changed nothing', [scoredRun]],
])('an unbuilt change refuses with %s and names both routes', (_name, dispatchRuns) => {
  expect(refusalFor({ dispatchRuns })).toBe(
    'dispatch obligation is unmet: no task branch is named; commit the change on the task branch and pass ' +
      '`--arg branch=<branch> --arg worktree=<path>`, or dispatch a run with ' +
      `\`${PLATFORM_SLUG} run start implement --key DEV-1 ...\` from this cursor`,
  )
})

test('a built change closes with no run', () => {
  expect(refusalFor({ metWaiverFacts: ['change-built'] })).toBeNull()
})

test.each([
  ['running', { ...scoredRun, terminal: false }, 'not terminal'],
  ['unscored', { ...scoredRun, needsVerdict: true }, 'a verdict'],
])('a %s run blocks a built change', (_state, run, message) => {
  expect(refusalFor({ metWaiverFacts: ['change-built'], dispatchRuns: [run] })).toContain(message)
})

test('the change is measured on the named branch', () => {
  const fixture = changeFixture()
  const gather = (args: Record<string, string>, runBranch: string | null = null) =>
    gatherChangeBuiltFact('fixture', args, fixture.d, runBranch)

  expect(gather({})).toEqual({ facts: [] })
  expect(gather({ branch: 'DEV-CB-change' })).toEqual({
    facts: [],
    condition: 'branch DEV-CB-change holds no commit past develop',
  })
  expect(gather({ branch: 'missing' }).condition).toContain(
    'change-built cannot be established: cannot resolve the current tip of branch missing',
  )
  fixture.commit()
  expect(gather({ worktree: fixture.repository })).toEqual({ facts: ['change-built'] })
  expect(gather({}, 'DEV-CB-change')).toEqual({ facts: ['change-built'] })
  fixture.d.query("UPDATE project SET settings='{}' WHERE name='fixture'").run()
  expect(gather({ branch: 'DEV-CB-change' }).condition).toContain('declares no landing branch')
})

test('a step declaring change-built closes on a direct commit and not before', async () => {
  const fixture = changeFixture()
  const close = () =>
    applyFloorDecision(
      {
        id: 1,
        record_id: newRecordId(),
        project: 'fixture',
        workflow_slug: 'fix-defect',
        mode_slug: 'single',
        workflow_key: 'DEV-1',
        task_record_id: null,
        args: JSON.stringify({ key: 'DEV-1', branch: 'DEV-CB-change' }),
        session_id: 'session-a',
        created_at: '2026-11-19T00:00:00.000Z',
        ordinal: 0,
        step_slug: 'implement-fix',
        state: 'running',
        closed: '[]',
      },
      [],
      { ...start, slug: 'implement-fix', dispatchWaivedBy: ['change-built'] },
      {},
      {},
      false,
      fixture.d,
    )

  const refused = await close()
  expect(refused.action).toBe('refuse')
  if (refused.action === 'refuse')
    expect(refused.message).toContain('branch DEV-CB-change holds no commit past develop')
  fixture.commit()
  expect((await close()).action).toBe('allow')
})
