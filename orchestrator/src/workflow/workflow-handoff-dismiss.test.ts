import { afterEach, expect, test } from 'bun:test'
import { passEveryFloor } from '../../test/workflow-floor-pass.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import { projects } from '../project/projects.ts'
import { installOverrideRequest } from '../refusal-override/refusal-override-pass.ts'
import { builtInAutonomyScope, resolveAutonomy } from './autonomy.ts'
import { productionStepCatalogue } from './step-catalogue.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import { composeWorkflowWithCursor, nextWorkflowStep } from './workflow-cursor.ts'
import { handoffWorkflow } from './workflow-handoff.ts'
import { checkResolvedWorkflowRendering } from './workflow-render-check-store.ts'
import { seedCurrentWorkflowTreeFixture } from './workflow-store.fixture.ts'
import { attachWorkflowText } from './workflow-text.ts'
import { composeWorkflow } from './workflows.ts'

const database = testDatabaseFixture((d) => {
  seedCurrentWorkflowTreeFixture(d, ['fix-defect'], 'tracked defect workflow fixture')
  d.query('UPDATE project SET settings=? WHERE name=?').run(
    JSON.stringify({
      gate: 'bun run check',
      trunk: 'main',
      tracker: { protocol: 'hub' },
      docs: { protocol: 'orch-docs' },
      release: { rungs: [], mergeMethod: 'squash', requiredChecks: [] },
    }),
    'fixture',
  )
})
const args = { key: 'DEV-3101' }
const context = { session: 'diagnose-dismissal', taskRecordId: 'task-DEV-3101' }

afterEach(() => installOverrideRequest(null))

test('fix-defect renders and composes its close paths for a project without signals', async () => {
  const d = database()
  for (const [mode, modeArgs, tail] of [
    ['single', args, ['promote-release', 'resolve-signal', 'close-task']],
    [
      'cohort',
      { ...args, signal: 'errors' },
      ['promote-release', 'observe-release', 'resolve-signal', 'close-task'],
    ],
    ['dismiss', args, ['resolve-signal', 'close-dismissed']],
  ] as const) {
    const composition = composeWorkflow('fix-defect', 'fixture', mode, modeArgs, d)
    expect(composition.needs.arguments).toBeUndefined()
    const steps = composition.steps.map(({ slug }) => slug)
    expect(mode === 'dismiss' ? steps : steps.slice(-tail.length)).toEqual([...tail])
  }
  expect(composeWorkflow('fix-defect', 'fixture', 'dismiss', {}, d).needs.arguments).toEqual([
    expect.objectContaining({ name: 'key' }),
  ])
  expect(await checkResolvedWorkflowRendering(d, projects(undefined, d))).toMatchObject({
    planFailures: [],
    failures: [],
    unresolvedProjects: [],
    notApplicable: [],
    resolutionFailures: [],
  })
})

test('diagnose hands the same task to dismiss once its diagnosis is recorded', async () => {
  const d = database()
  const live = {
    resolution: resolveAutonomy(
      productionStepCatalogue(d).definition.steps,
      [builtInAutonomyScope('autonomous')],
      'fix-defect',
    ),
  }
  const opened = await composeWorkflowWithCursor(
    'fix-defect',
    'fixture',
    'single',
    args,
    context,
    d,
    {},
    live,
  )
  const store = taskFlowReadStore(d)
  const cursor = opened.cursor!.id
  const refresh = (await store.stageByHandle('fixture', cursor))!
  passEveryFloor()
  await nextWorkflowStep(refresh, 'fixture', args, 'Refresh supplied by the fixture.', context, d)
  installOverrideRequest(null)
  const row = (await store.stageByHandle('fixture', cursor))!
  expect(row.step_slug).toBe('diagnose')

  const handoff = {
    row,
    workflow: 'fix-defect',
    mode: 'dismiss',
    args,
    reason: 'already fixed',
    context,
    live,
    database: d,
  }
  await expect(handoffWorkflow(handoff)).rejects.toThrow('floor recorded-artifact is unmet')
  const artifact = await attachWorkflowText(
    { project: 'fixture', workflow: 'fix-defect', mode: 'single', key: args.key },
    cursor,
    'Already fixed. The released code handled the original failing input.',
    context,
    d,
  )
  const result = await handoffWorkflow({ ...handoff, evidence: { artifacts: [artifact] } })
  expect(await store.stageByHandle('fixture', result.cursor)).toMatchObject({
    workflow_key: args.key,
    mode_slug: 'dismiss',
    step_slug: 'resolve-signal',
    handed_off_from_record_id: row.record_id,
  })
})
