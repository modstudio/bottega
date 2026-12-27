import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import { composeWorkflowWithCursor } from './workflow-cursor.ts'
import { getWorkflowStepWithCursor } from './workflow-cursor-serve.ts'
import {
  selectAndNextWorkflowStep as nextWorkflowStep,
  testPorts,
} from './workflow-cursor-test.fixture.ts'
import { seedCurrentWorkflowTreeFixture } from './workflow-store.fixture.ts'
import { KEYLESS_TRACKER_ACTION_KEY } from './workflow-template.ts'
import { parseWorkflowTree } from './workflow-tree.ts'
import { collectWorkflowTree } from './workflow-tree-files.ts'
import {
  composeWorkflow,
  getWorkflowStep,
  promoteWorkflowLocal,
  setWorkflowLocal,
} from './workflows.ts'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const tree = parseWorkflowTree(collectWorkflowTree(root))
const planTask = tree.workflows.find(({ slug }) => slug === 'plan-task')!

const database = testDatabaseFixture((d) => {
  seedCurrentWorkflowTreeFixture(d, ['plan-task', 'operate'], 'current tree fixture')
})

test.each([
  ['default', 'confirm-write', false],
  ['production', 'confirm-production-write', true],
] as const)(
  'operate %s composes keylessly with its confirmation rule',
  (mode, confirmation, operatorRuling) => {
    const composition = composeWorkflow('operate', 'fixture', mode, {}, database())

    expect(composition.steps.find(({ slug }) => slug === confirmation)).toMatchObject({
      operatorRuling,
    })
  },
)

test('every plan-task step renders on a keyless cursor in every mode', async () => {
  const d = database()
  for (const mode of planTask.definition.modes) {
    const composition = composeWorkflow('plan-task', 'fixture', mode.slug, {}, d)
    for (const { slug } of composition.steps) {
      const step = getWorkflowStep('plan-task', 'fixture', slug, {}, d, { mode: mode.slug })
      expect(step.body).not.toContain('{{tracker.actions.')
    }
  }
})

test('a keyed plan-task start renders its epic commands with the cursor key', () => {
  const body = getWorkflowStep(
    'plan-task',
    'fixture',
    'start',
    { key: 'DEV-2483' },
    database(),
  ).body

  expect(body).toContain(
    `${PLATFORM_SLUG} workflow queue <child> --session <name> --project fixture`,
  )
  expect(body).toContain(
    `${PLATFORM_SLUG} workflow start-child --cursor <cursor> --project fixture [--task <child>]`,
  )
  expect(body).toContain(`${PLATFORM_SLUG} workflow next --cursor <cursor> --task DEV-2483`)
  expect(body).not.toContain('{{key}}')
})

test('a keyless plan-task start renders the key argument placeholder', () => {
  const body = getWorkflowStep('plan-task', 'fixture', 'start', {}, database()).body

  expect(body).toContain(`${PLATFORM_SLUG} workflow next --cursor <cursor> --task <key>`)
  expect(body).not.toContain('{{key}}')
})

test('a workflow without a key argument adopts --task and renders and closes its next step', async () => {
  const d = database()
  const current = productionStepCatalogue(d).definition
  const catalogue = setStepCatalogueLocal(
    {
      ...current,
      steps: [
        ...current.steps,
        {
          slug: 'bind-task',
          lifecycle: 'implement',
          title: 'Bind task',
          body: 'Update with {{tracker.actions.update}}.',
          stage: 'plan',
          floor: ['tracker-transition'],
          jobs: [],
          actions: [],
          autonomy: 'auto',
          needs: ['tracker'],
        },
        {
          slug: 'read-bound-task',
          lifecycle: 'implement',
          title: 'Read bound task',
          body: 'Read with {{tracker.actions.get}}.',
          stage: 'plan',
          floor: ['tracker-transition'],
          jobs: [],
          actions: [],
          autonomy: 'auto',
          needs: ['tracker'],
        },
      ],
    },
    'keyless binding fixture',
    'test',
    d,
  )
  promoteStepCatalogueLocal(catalogue.n, 'keyless binding fixture', 'test', d)
  const workflow = setWorkflowLocal(
    'keyless-binding',
    {
      title: 'Keyless binding',
      description: 'Binds a created task.',
      arguments: [],
      modes: [
        {
          slug: 'default',
          title: 'Default',
          default: true,
          steps: ['bind-task', 'read-bound-task'],
        },
      ],
    },
    'keyless binding fixture',
    'test',
    d,
  )
  promoteWorkflowLocal('keyless-binding', workflow.n, 'keyless binding fixture', 'test', d)

  const context = { session: 'keyless-binding-session' }
  const opened = await composeWorkflowWithCursor(
    'keyless-binding',
    'fixture',
    'default',
    {},
    context,
    d,
    {},
    {},
  )
  const cursor = opened.cursor!.id
  const served = await getWorkflowStepWithCursor(
    'keyless-binding',
    'fixture',
    'bind-task',
    {},
    'default',
    context,
    d,
    {},
    cursor,
  )
  expect(served.body).toContain(KEYLESS_TRACKER_ACTION_KEY)

  await expect(
    nextWorkflowStep(
      'keyless-binding',
      'fixture',
      'default',
      {},
      'created task',
      context,
      d,
      {},
      testPorts,
      cursor,
    ),
  ).rejects.toThrow(`--cursor ${cursor} --project fixture --task <KEY>`)
  expect(
    d.query('SELECT ordinal,workflow_key FROM workflow_cursor WHERE number=?').get(cursor),
  ).toEqual({ ordinal: 0, workflow_key: '' })

  const advanced = await nextWorkflowStep(
    'keyless-binding',
    'fixture',
    'default',
    {},
    'created task',
    context,
    d,
    { task: 'DEV-822' },
    testPorts,
    cursor,
  )
  expect(advanced).toContain('DEV-822')
  expect(advanced).not.toContain(`task show ${KEYLESS_TRACKER_ACTION_KEY}`)
  expect(
    await nextWorkflowStep(
      'keyless-binding',
      'fixture',
      'default',
      {},
      'read the bound task',
      context,
      d,
      { task: 'DEV-822' },
      testPorts,
      cursor,
    ),
  ).toContain('is finished')
})

test('a prose KEY marker without a key-bound tracker action closes keylessly', async () => {
  const d = database()
  const current = productionStepCatalogue(d).definition
  const catalogue = setStepCatalogueLocal(
    {
      ...current,
      steps: [
        ...current.steps,
        {
          slug: 'prose-key-marker',
          lifecycle: 'implement',
          title: 'Prose key marker',
          body: `Document ${KEYLESS_TRACKER_ACTION_KEY} as an example.`,
          stage: 'plan',
          floor: ['ruling'],
          jobs: [],
          actions: [],
          autonomy: 'auto',
          needs: [],
        },
      ],
    },
    'prose key marker fixture',
    'test',
    d,
  )
  promoteStepCatalogueLocal(catalogue.n, 'prose key marker fixture', 'test', d)
  const workflow = setWorkflowLocal(
    'prose-key-marker',
    {
      title: 'Prose key marker',
      description: 'Mentions the marker without using a tracker action.',
      arguments: [],
      modes: [
        {
          slug: 'default',
          title: 'Default',
          default: true,
          steps: ['prose-key-marker'],
        },
      ],
    },
    'prose key marker fixture',
    'test',
    d,
  )
  promoteWorkflowLocal('prose-key-marker', workflow.n, 'prose key marker fixture', 'test', d)
  const context = { session: 'prose-key-marker-session' }
  const opened = await composeWorkflowWithCursor(
    'prose-key-marker',
    'fixture',
    'default',
    {},
    context,
    d,
    {},
    {},
  )

  expect(
    await nextWorkflowStep(
      'prose-key-marker',
      'fixture',
      'default',
      {},
      'documented the example',
      context,
      d,
      {},
      testPorts,
      opened.cursor!.id,
      { ruling: 'Proceed.', basis: 'the test fixture', channel: 'mcp' },
    ),
  ).toContain('is finished')
})

test('operator-ruling cursor refusals name the bound question remedy', async () => {
  const d = database()
  const current = productionStepCatalogue(d).definition
  const catalogue = setStepCatalogueLocal(
    {
      ...current,
      steps: [
        ...current.steps,
        {
          slug: 'operator-signoff',
          lifecycle: 'implement',
          title: 'Operator signoff',
          body: 'Obtain operator signoff.',
          stage: 'plan',
          floor: ['ruling'],
          operatorRuling: true,
          jobs: [],
          actions: [],
          autonomy: 'auto',
          needs: [],
        },
      ],
    },
    'operator ruling refusal fixture',
    'test',
    d,
  )
  promoteStepCatalogueLocal(catalogue.n, 'operator ruling refusal fixture', 'test', d)
  const workflow = setWorkflowLocal(
    'operator-signoff',
    {
      title: 'Operator signoff',
      description: 'Requires operator signoff.',
      arguments: [],
      modes: [
        {
          slug: 'default',
          title: 'Default',
          default: true,
          steps: ['operator-signoff'],
        },
      ],
    },
    'operator ruling refusal fixture',
    'test',
    d,
  )
  promoteWorkflowLocal('operator-signoff', workflow.n, 'operator ruling refusal fixture', 'test', d)

  const answeredContext = { session: 'operator-signoff-answered' }
  const answered = await composeWorkflowWithCursor(
    'operator-signoff',
    'fixture',
    'default',
    {},
    answeredContext,
    d,
    {},
    {},
  )
  const answeredCursor = answered.cursor!.id
  const cursorRecord = d
    .query<{ record_id: string }, [number]>('SELECT record_id FROM workflow_cursor WHERE number=?')
    .get(answeredCursor)!
  const question = d
    .query<{ number: number }, [string, string]>(
      `INSERT INTO question
        (number,record_id,workflow_cursor_record_id,asked_at,question,asked_via,answered_at,answer,answerer_kind,workflow_step_ordinal,workflow_step_slug)
       VALUES ((SELECT COALESCE(MAX(number),0)+1 FROM question),?,?,'2026-11-01','Approve?','workflow','2026-11-01T00:00:01.000Z','yes','operator',1,'operator-signoff')
       RETURNING number`,
    )
    .get(newRecordId(), cursorRecord.record_id)!
  await expect(
    nextWorkflowStep(
      'operator-signoff',
      'fixture',
      'default',
      {},
      'approved',
      answeredContext,
      d,
      {},
      testPorts,
      answeredCursor,
    ),
  ).rejects.toThrow(`--ruling ${question.number}`)

  d.query(
    `UPDATE question
        SET overturned_at='2026-11-01T00:00:02.000Z',replacement='Obtain security approval instead.'
      WHERE number=?`,
  ).run(question.number)
  await expect(
    nextWorkflowStep(
      'operator-signoff',
      'fixture',
      'default',
      {},
      'approved',
      answeredContext,
      d,
      { ruling: question.number },
      testPorts,
      answeredCursor,
    ),
  ).rejects.toThrow('workflow await')

  const emptyContext = { session: 'operator-signoff-empty' }
  const empty = await composeWorkflowWithCursor(
    'operator-signoff',
    'fixture',
    'default',
    {},
    emptyContext,
    d,
    {},
    {},
  )
  await expect(
    nextWorkflowStep(
      'operator-signoff',
      'fixture',
      'default',
      {},
      'approved',
      emptyContext,
      d,
      {},
      testPorts,
      empty.cursor!.id,
    ),
  ).rejects.toThrow('workflow await')
})

test('next refuses an undeclared argument before storing it and a correct next still renders', async () => {
  const d = database()
  const current = productionStepCatalogue(d).definition
  const catalogue = setStepCatalogueLocal(
    {
      ...current,
      steps: [
        ...current.steps,
        {
          slug: 'argument-entry',
          lifecycle: 'implement',
          title: 'Argument entry',
          body: 'Close with a declared argument.',
          stage: 'plan',
          floor: ['ruling'],
          jobs: [],
          actions: [],
          autonomy: 'auto',
          needs: [],
        },
        {
          slug: 'argument-rendered',
          lifecycle: 'implement',
          title: 'Argument rendered',
          body: 'Rendered after valid next.',
          stage: 'plan',
          floor: ['ruling'],
          jobs: [],
          actions: [],
          autonomy: 'auto',
          needs: [],
        },
      ],
    },
    'unknown next argument fixture',
    'test',
    d,
  )
  promoteStepCatalogueLocal(catalogue.n, 'unknown next argument fixture', 'test', d)
  const workflow = setWorkflowLocal(
    'unknown-next-argument',
    {
      title: 'Unknown next argument',
      description: 'Refuses unknown arguments before persistence.',
      arguments: [{ name: 'key', required: false, description: 'Task key.' }],
      modes: [
        {
          slug: 'default',
          title: 'Default',
          default: true,
          steps: ['argument-entry', 'argument-rendered'],
        },
      ],
    },
    'unknown next argument fixture',
    'test',
    d,
  )
  promoteWorkflowLocal(
    'unknown-next-argument',
    workflow.n,
    'unknown next argument fixture',
    'test',
    d,
  )
  const context = { session: 'unknown-next-argument-session' }
  const opened = await composeWorkflowWithCursor(
    'unknown-next-argument',
    'fixture',
    'default',
    {},
    context,
    d,
    {},
    {},
  )
  const cursor = opened.cursor!.id
  const before = d
    .query<{ args: string }, [number]>('SELECT args FROM workflow_cursor WHERE number=?')
    .get(cursor)!

  await expect(
    nextWorkflowStep(
      'unknown-next-argument',
      'fixture',
      'default',
      { typo: 'value' },
      'invalid close',
      context,
      d,
      {},
      testPorts,
      cursor,
    ),
  ).rejects.toThrow(
    `workflow next cursor ${cursor}: workflow "unknown-next-argument" has no argument "typo"; declared arguments: key`,
  )
  expect(
    d
      .query<{ args: string }, [number]>('SELECT args FROM workflow_cursor WHERE number=?')
      .get(cursor),
  ).toEqual(before)
  expect(
    await nextWorkflowStep(
      'unknown-next-argument',
      'fixture',
      'default',
      {},
      'valid close',
      context,
      d,
      {},
      testPorts,
      cursor,
      { ruling: 'Proceed.', basis: 'the test fixture', channel: 'mcp' },
    ),
  ).toContain('Rendered after valid next.')
})

test('a step key argument adopts an explicitly selected keyless cursor', async () => {
  const d = database()
  const opened = await composeWorkflowWithCursor(
    'plan-task',
    'fixture',
    'requirements',
    {},
    { session: 'key-mismatch-session' },
    d,
    {},
    {},
  )
  const served = await getWorkflowStepWithCursor(
    'plan-task',
    'fixture',
    'dedupe',
    { key: 'DEV-1873' },
    'requirements',
    { session: 'key-mismatch-session', taskRecordId: 'task-DEV-1873' },
    d,
    {},
    opened.cursor!.id,
  )
  expect(served.cursor).toBe(opened.cursor!.id)
  expect(
    d
      .query('SELECT workflow_key,task_record_id FROM workflow_cursor WHERE number=?')
      .get(opened.cursor!.id),
  ).toEqual({ workflow_key: 'DEV-1873', task_record_id: 'task-DEV-1873' })
})

test('compose refuses an undeclared argument and lists the declared arguments', async () => {
  expect(() =>
    composeWorkflow('plan-task', 'fixture', 'requirements', { typo: 'value' }, database()),
  ).toThrow('workflow "plan-task" has no argument "typo"; declared arguments: key')
})
