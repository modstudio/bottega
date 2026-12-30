import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import { projects } from '../project/projects.ts'
import {
  promoteStepCatalogueLocal,
  type StepCatalogueDefinition,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import { composeWorkflowWithCursor } from './workflow-cursor.ts'
import { selectAndNextWorkflowStep } from './workflow-cursor-test.fixture.ts'
import { renderWorkflowComposition } from './workflow-render.ts'
import { checkResolvedWorkflowRendering } from './workflow-render-check-store.ts'
import { seedCurrentWorkflowTreeFixture } from './workflow-store.fixture.ts'
import { attachWorkflowText, showWorkflowText } from './workflow-text.ts'
import {
  composeWorkflow,
  listResolvedWorkflows,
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
  d.query('INSERT INTO project (record_id,name,path,stack,settings) VALUES (?,?,?,?,?)').run(
    newRecordId(),
    'with-signals',
    '/with-signals',
    'bun',
    JSON.stringify({
      tracker: { protocol: 'hub' },
      docs: { protocol: 'orch-docs' },
      gate: 'true',
      signals: { sources: [{ name: 'errors', list: 'error_list' }] },
    }),
  )
})

test.each([
  ['fixture', 'touched'],
  ['fixture', 'full'],
  ['with-signals', 'touched'],
  ['with-signals', 'full'],
])('canon review for %s in %s mode composes all steps in order', (project, mode) => {
  using d = canonReviewDatabase()
  const composed = composeWorkflow('canon-review', project, mode, {}, d)

  expect(composed.steps.map(({ slug }) => slug)).toEqual([
    'canon-gather',
    'canon-contradictions',
    'canon-claims',
    'canon-findings',
    'close',
  ])
})

test('canon review asks for a mode when one was not supplied', () => {
  using d = canonReviewDatabase()
  const composed = composeWorkflow('canon-review', 'fixture', undefined, {}, d)

  expect(composed.steps).toEqual([])
  const rendered = renderWorkflowComposition(composed)
  expect(rendered).toContain('Choose a mode by answering its question')
  expect(rendered).toContain('touched: Should the review start from canon changed')
  expect(rendered).toContain('full: Should the review cover canon in scope')
})

test('the workflow list includes the production canon review', () => {
  using d = canonReviewDatabase()

  expect(listResolvedWorkflows(null, d)).toContainEqual(
    expect.objectContaining({ slug: 'canon-review', title: 'Review the canon', production_n: 1 }),
  )
})

test('canon review passes the render check for both signal settings', async () => {
  using d = canonReviewDatabase()

  expect(await checkResolvedWorkflowRendering(d, projects(undefined, d))).toEqual({
    checkedSpaces: [
      { project: 'fixture', spaces: [null] },
      { project: 'with-signals', spaces: [null] },
    ],
    planFailures: [],
    failures: [],
    unresolvedProjects: [],
    notApplicable: [],
    resolutionFailures: [],
  })
})

test('canon review keeps its scope and candidate artifacts available for findings', async () => {
  using d = canonReviewDatabase()
  const context = { session: 'canon-review-evidence' }
  const composition = await composeWorkflowWithCursor(
    'canon-review',
    'fixture',
    'touched',
    {},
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
  const attachments: string[] = []

  for (const [, body] of recorded) {
    const artifact = await attachWorkflowText(
      { project: 'fixture', workflow: 'canon-review', mode: 'touched' },
      cursor,
      body,
      context,
      d,
    )
    attachments.push(artifact)
    await selectAndNextWorkflowStep(
      'canon-review',
      'fixture',
      'touched',
      {},
      `Evidence recorded as ${artifact}`,
      context,
      d,
      { artifacts: [artifact] },
      undefined,
      cursor,
    )
  }

  const readable = await Promise.all(attachments.map((artifact) => showWorkflowText(artifact, d)))
  expect(readable.map((text) => text.kind === 'live' && [text.stepSlug, text.body])).toEqual(
    recorded,
  )
})
