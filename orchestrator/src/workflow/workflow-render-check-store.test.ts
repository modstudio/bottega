import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import { projects } from '../project/projects.ts'
import {
  promoteStepCatalogueLocal,
  type StepCatalogueDefinition,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import { composeWorkflowWithCursor } from './workflow-cursor.ts'
import { selectAndNextWorkflowStep } from './workflow-cursor-test.fixture.ts'
import { renderCheckRefusal } from './workflow-render-check.ts'
import { checkResolvedWorkflowRendering } from './workflow-render-check-store.ts'
import { seedCurrentWorkflowTreeFixture } from './workflow-store.fixture.ts'
import { attachWorkflowText, showWorkflowText } from './workflow-text.ts'
import {
  composeWorkflow,
  promoteWorkflowLocal,
  setWorkflowLocal,
  type WorkflowDefinition,
} from './workflows.ts'

const catalogue: StepCatalogueDefinition = {
  steps: [
    {
      slug: 'collect',
      lifecycle: 'implement',
      title: 'Collect signals',
      body: 'Collect signals.',
      floor: ['recorded-artifact'],
      jobs: [],
      actions: [],
      stage: 'review',
      autonomy: 'auto',
      needs: ['signals'],
    },
  ],
}

const workflow: WorkflowDefinition = {
  title: 'Signal workflow',
  description: 'Needs project signals.',
  arguments: [],
  modes: [{ slug: 'default', title: 'Default', default: true, steps: ['collect'] }],
}

const database = testDatabaseFixture((d) => {
  const catalogueDraft = setStepCatalogueLocal(catalogue, 'render check fixture', 'test', d)
  promoteStepCatalogueLocal(catalogueDraft.n, 'render check fixture', 'test', d)
  for (const slug of ['composed', 'never-composed']) {
    const draft = setWorkflowLocal(slug, workflow, 'render check fixture', 'test', d)
    promoteWorkflowLocal(slug, draft.n, 'render check fixture', 'test', d)
  }
  d.query('INSERT INTO project (record_id,name,path,stack,settings) VALUES (?,?,?,?,?)').run(
    '01990000-0000-7000-8000-000000002425',
    'fixture',
    '/fixture',
    'bun',
    JSON.stringify({
      docs: { protocol: 'orch-docs' },
      signals: { sources: [{ name: 'fixture', list: 'true' }] },
    }),
  )
})

test('resolved render check separates composed and never-composed fact misses', async () => {
  const d = database()
  await composeWorkflowWithCursor(
    'composed',
    'fixture',
    'default',
    {},
    { session: 'render-check-test' },
    d,
    {},
    {},
  )
  d.query('UPDATE project SET settings=? WHERE name=?').run(
    JSON.stringify({ docs: { protocol: 'orch-docs' } }),
    'fixture',
  )

  const result = await checkResolvedWorkflowRendering(d, projects(undefined, d))
  const remedy =
    `signals; set with: ${PLATFORM_SLUG} project set fixture --settings ` +
    `'{"signals":{"sources":[{"name":"<label>","list":"<command-or-tool>"}]}}'`

  expect(result.unresolvedProjects).toEqual([
    { project: 'fixture', workflows: ['composed'], facts: [remedy] },
  ])
  expect(result.notApplicable).toEqual([
    { project: 'fixture', workflows: ['never-composed'], facts: [remedy] },
  ])
})

const canonReviewDatabase = testDatabaseFixture((d) => {
  seedCurrentWorkflowTreeFixture(d, ['canon-review'], 'canon review fixture')
  d.query(
    "UPDATE project SET settings=json_set(settings,'$.gate','true') WHERE name='fixture'",
  ).run()
})

test.each(['touched', 'full'])('canon review in %s mode composes all steps in order', (mode) => {
  using d = canonReviewDatabase()
  const composed = composeWorkflow('canon-review', 'fixture', mode, {}, d)

  expect(composed.steps.map(({ slug }) => slug)).toEqual([
    'canon-gather',
    'canon-contradictions',
    'canon-claims',
    'canon-findings',
    'close',
  ])
})

test('canon review keeps its scope and candidate artifacts available for findings', async () => {
  using d = canonReviewDatabase()
  const scope = 'task closure'
  const context = { session: 'canon-review-evidence' }
  const composition = await composeWorkflowWithCursor(
    'canon-review',
    'fixture',
    'touched',
    { scope },
    context,
    d,
    {},
    {},
  )
  const cursor = composition.cursor!.id
  const recorded: [string, string][] = [
    ['canon-gather', 'Review the changed canon on task closure.'],
    ['canon-contradictions', 'No contradictory pair was found.'],
    ['canon-claims', 'No false claim was found.'],
  ]

  for (const [, body] of recorded) {
    const artifact = await attachWorkflowText(
      { project: 'fixture', workflow: 'canon-review', mode: 'touched' },
      cursor,
      body,
      context,
      d,
    )
    await selectAndNextWorkflowStep(
      'canon-review',
      'fixture',
      'touched',
      { scope },
      `Evidence recorded as ${artifact}`,
      context,
      d,
      { artifacts: [artifact] },
      undefined,
      cursor,
    )
  }

  const row = (await taskFlowReadStore(d).stageByHandle('fixture', cursor))!
  const notes = (JSON.parse(row.closed) as { note: string }[]).map(({ note }) => note)
  const readable = await Promise.all(
    notes.map((note) => showWorkflowText(note.replace('Evidence recorded as ', ''), d)),
  )

  expect(row.step_slug).toBe('canon-findings')
  expect(JSON.parse(row.args)).toMatchObject({ scope })
  expect(readable.map((text) => text.kind === 'live' && [text.stepSlug, text.body])).toEqual(
    recorded,
  )
})

const intakeDatabase = testDatabaseFixture((d) => {
  seedCurrentWorkflowTreeFixture(d, ['intake'], 'intake render fixture')
  d.query(
    "UPDATE project SET settings=json_set(settings,'$.gate','true') WHERE name='fixture'",
  ).run()
})

const intakeModes = [
  [undefined, 'default', ['collect', 'cohort', 'record', 'select']],
  [
    'drain',
    'drain',
    ['collect', 'cohort', 'record', 'sort-queue', 'work-queue', 'summarize-queue'],
  ],
  ['calibrate', 'calibrate', ['collect', 'judge-signals', 'rule-signals']],
] as const

function declareIntakeSignals(d: ReturnType<typeof intakeDatabase>) {
  d.query(
    `UPDATE project SET settings=json_set(settings,'$.signals',json(?)) WHERE name='fixture'`,
  ).run(JSON.stringify({ sources: [{ name: 'errors', list: 'error_list' }] }))
}

test.each(intakeModes)('intake with mode %s selects %s in order', (mode, selected, steps) => {
  using d = intakeDatabase()
  declareIntakeSignals(d)

  const composed = composeWorkflow('intake', 'fixture', mode, { window: 'past day' }, d)

  expect(composed.mode?.slug).toBe(selected)
  expect(composed.steps.map(({ slug }) => slug)).toEqual([...steps])
})

test('intake renders with signals and is not applicable without them', async () => {
  using d = intakeDatabase()
  const withoutSignals = await checkResolvedWorkflowRendering(d, projects(undefined, d))
  expect(renderCheckRefusal(withoutSignals)).toBeNull()
  expect(withoutSignals.notApplicable).toContainEqual({
    project: 'fixture',
    workflows: ['intake'],
    facts: [expect.stringContaining('signals; set with:')],
  })

  declareIntakeSignals(d)
  const withSignals = await checkResolvedWorkflowRendering(d, projects(undefined, d))
  expect(renderCheckRefusal(withSignals)).toBeNull()
  expect(withSignals.notApplicable.flatMap(({ workflows }) => workflows)).not.toContain('intake')
  expect(withSignals.unresolvedProjects.flatMap(({ workflows }) => workflows)).not.toContain(
    'intake',
  )
  expect(withSignals.resolutionFailures.map(({ workflow }) => workflow)).not.toContain('intake')
})

test('an empty drain finishes without asking for a ruling', async () => {
  using d = intakeDatabase()
  declareIntakeSignals(d)
  const context = { session: 'empty-intake-drain' }
  const identity = { project: 'fixture', workflow: 'intake', mode: 'drain' }
  const composed = await composeWorkflowWithCursor(
    'intake',
    'fixture',
    'drain',
    {},
    context,
    d,
    {},
    {},
  )
  const cursor = composed.cursor!.id
  for (const body of [
    'No open signals.',
    'No cohorts.',
    'No live work or past fixes to check.',
    'All queue lanes are empty.',
    'No cohorts worked.',
  ]) {
    const artifact = await attachWorkflowText(identity, cursor, body, context, d)
    await selectAndNextWorkflowStep(
      'intake',
      'fixture',
      'drain',
      {},
      `Evidence recorded as ${artifact}`,
      context,
      d,
      { artifacts: [artifact] },
      undefined,
      cursor,
    )
  }

  const summary = 'No fixes, dismissals, open cohorts, or decisions.'
  await selectAndNextWorkflowStep(
    'intake',
    'fixture',
    'drain',
    {},
    summary,
    context,
    d,
    {},
    undefined,
    cursor,
    undefined,
    'nothing-to-decide',
  )
  const row = (await taskFlowReadStore(d).stageByHandle('fixture', cursor))!
  expect(row.state).toBe('done')
  expect(JSON.parse(row.closed).at(-1)).toMatchObject({
    slug: 'summarize-queue',
    note: summary,
  })
})
