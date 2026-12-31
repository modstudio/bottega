import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { resolvedRecordOrigin } from '../../../shared/record-api-url.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { fixtureProjectRecordId, migratedTestDatabase } from '../database/test-database.fixture.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { identity } from '../record/record-api-identity.fixture.ts'
import { flowCursorStore } from './flow-cursor-store.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import { awaitWorkflowRuling } from './workflow-cursor.ts'
import { adoptWorkflowTask } from './workflow-cursor-adoption.ts'
import { bindCursorArguments } from './workflow-cursor-binding.ts'
import { closeCursorResult } from './workflow-cursor-close.ts'
import { ruleWorkflow } from './workflow-cursor-ruling.ts'
import { getWorkflowStepWithCursor } from './workflow-cursor-serve.ts'
import { handoffWorkflow } from './workflow-handoff.ts'
import { repinWorkflowCursor } from './workflow-repin.ts'
import { attachWorkflowText } from './workflow-text.ts'

const project = 'fixture'
const slug = 'flow-commands'
const session = 'flow-command-owner'
const pinArguments = { label: 'before' }
const artifact = 'c'.repeat(40)
const definition = {
  title: 'Flow commands',
  description: 'A workflow for exercising lifecycle commands.',
  arguments: [{ name: 'label', description: 'The displayed label.', rebind: true }],
  modes: [
    {
      slug: 'default',
      title: 'Default',
      default: true,
      steps: [
        'first',
        { step: 'optional', when: { step: 'first', outcome: ['continue'] } },
        'last',
      ],
    },
  ],
}
const steps = ['first', 'optional', 'last'].map((slug) => ({
  slug,
  title: slug,
  body: 'Current label {{label}}.',
  stage: 'review',
  lifecycle: 'explore' as const,
  step: 'record',
  floor: slug === 'first' ? ['recorded-artifact'] : [],
  jobs: [],
  actions: [],
  autonomy: 'auto',
  needs: [],
  ...(slug === 'first' ? { outcomes: ['continue', 'skip'] } : {}),
}))

type Seed = () => { workflowVersionId: string; catalogueVersionId: string }
type Pin = ReturnType<Seed>

function seedDefinitions(d: Database, pin: Pin) {
  d.run('INSERT INTO workflow(record_id,slug,created_at) VALUES (?,?,?)', [
    pin.workflowVersionId,
    slug,
    'now',
  ])
  d.run('UPDATE workflow_version SET workflow_record_id=? WHERE record_id=?', [
    pin.workflowVersionId,
    pin.workflowVersionId,
  ])
  d.run(
    `INSERT INTO workflow_version(record_id,workflow_record_id,n,status,definition,author,reason,created_at)
         VALUES (?,?,1,'production',?,'test','fixture','now')
         ON CONFLICT(record_id) DO UPDATE SET definition=excluded.definition`,
    [pin.workflowVersionId, pin.workflowVersionId, JSON.stringify(definition)],
  )
  d.run('INSERT INTO step_catalogue(record_id,slug,created_at) VALUES (?,?,?)', [
    pin.catalogueVersionId,
    'flow-commands',
    'now',
  ])
  d.run(
    `INSERT INTO step_catalogue_version(record_id,catalogue_record_id,n,status,definition,author,reason,created_at)
         VALUES (?,?,1,'production',?,'test','fixture','now')
         ON CONFLICT(record_id) DO UPDATE SET definition=excluded.definition`,
    [pin.catalogueVersionId, pin.catalogueVersionId, JSON.stringify({ steps })],
  )
}

function setupHosted(d: Database, projectId: string, client: RecordLifecycleClient) {
  const memory = createMemoryRecordApiClient({ taskFlowStages: [] })
  d.run('UPDATE project SET record_id=?, settings=? WHERE name=?', [
    projectId,
    JSON.stringify({ space: 'space-a', docs: { protocol: 'orch-docs' } }),
    project,
  ])
  d.run('INSERT INTO record_install_binding(id, bound_at, record_origin) VALUES(1,?,?)', [
    'now',
    resolvedRecordOrigin(),
  ])
  const hosted = { ...memory, ...client, whoami: async () => identity }
  installRecordApiClient(hosted)
  return hosted
}

async function open(client: RecordLifecycleClient, projectId: string, pin: Pin) {
  const destination = { destinationSpaceId: '' }
  const change = await client.openLifecycleFlow(
    { projectId, session, machine: 'fixture-machine' },
    destination,
  )
  const flow = flowCursorStore(client, destination, { project, taskRecordId: null }, () => ({
    workflow: { slug, version: 1 },
    catalogue: { version: 1 },
    mode: { slug: 'default' },
    steps,
  }))
  await flow.start(change, { ...pin, arguments: pinArguments, stepPlan: null }, steps[0]!)
  return change
}

async function advanceFlow(d: Database, cursor: number, context: { session: string }) {
  const step = await getWorkflowStepWithCursor(
    slug,
    project,
    'first',
    pinArguments,
    'default',
    context,
    d,
    {},
    cursor,
  )
  expect(step.slug).toBe('first')
  const target = { cursor, project, workflow: slug, mode: 'default', context }
  const next = await closeCursorResult(
    {
      ...target,
      action: 'next',
      args: { label: 'after' },
      note: 'Reviewed the change.',
      evidence: { artifacts: [artifact] },
      floorPorts: { resolveCommit: () => artifact },
      outcome: 'skip',
    },
    d,
  )
  expect(next.stepSlug).toBe('last')
  expect(next.text).toContain('Current label after.')
  const row = await taskFlowReadStore(d, undefined, { project }).stageByHandle(project, cursor)
  expect(JSON.parse(row!.closed)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        slug: 'first',
        note: 'Reviewed the change.',
        outcome: 'skip',
        evidence: [artifact],
      }),
      expect.objectContaining({ slug: 'optional', skipped: expect.anything() }),
      expect.objectContaining({ event: 'argument-rebound' }),
    ]),
  )
  const finish = await closeCursorResult(
    {
      ...target,
      action: 'next',
      args: { label: 'after' },
      note: 'Finished the workflow.',
    },
    d,
  )
  expect(finish.finished).toBeTrue()
  expect(
    (await taskFlowReadStore(d, undefined, { project }).stageByHandle(project, cursor))?.state,
  ).toBe('done')
}

async function refuseFlowOperations(
  d: Database,
  change: Awaited<ReturnType<typeof open>>,
  context: { session: string; taskFlowClient?: ReturnType<typeof setupHosted> },
) {
  const cursor = change.number!
  const row = (await taskFlowReadStore(d, context.taskFlowClient, { project }).stageByHandle(
    project,
    cursor,
  ))!
  const identity = { project, workflow: slug, mode: 'default' }
  const target = { ...identity, cursor, args: pinArguments, context }
  const foreign = { ...target, context: { ...context, session: 'foreign' } }
  const operations: Array<[string, () => Promise<unknown>]> = [
    [
      'await',
      () =>
        awaitWorkflowRuling(
          slug,
          project,
          'default',
          pinArguments,
          'Which option should proceed?',
          context,
          d,
          undefined,
          cursor,
        ),
    ],
    [
      'rule',
      () =>
        ruleWorkflow(
          slug,
          project,
          'default',
          pinArguments,
          'Proceed with the first option.',
          false,
          'cli',
          context,
          d,
          cursor,
        ),
    ],
    [
      'self-ruling',
      () =>
        closeCursorResult(
          {
            ...target,
            action: 'next',
            note: 'Reviewed.',
            selfRuling: {
              ruling: 'Proceed with the first option.',
              basis: 'The review succeeded.',
              channel: 'cli',
            },
          },
          d,
        ),
    ],
    [
      'handoff',
      () =>
        handoffWorkflow({
          row,
          workflow: slug,
          args: pinArguments,
          reason: 'Transfer this work.',
          context,
          live: {},
          database: d,
        }),
    ],
    [
      'repin',
      () =>
        repinWorkflowCursor({ row, reason: 'Use the current definition.', context, database: d }),
    ],
    [
      'attach-text',
      () => attachWorkflowText(identity, cursor, 'A complete working note.', context, d),
    ],
    ['adoption', () => adoptWorkflowTask(row, 'DEV-999', null, d, context.taskFlowClient)],
    [
      'rebind',
      () =>
        bindCursorArguments(
          { project, cursorRecordId: row.record_id, worktree: '/fixture/tree' },
          d,
          context.taskFlowClient,
        ),
    ],
    [session, () => closeCursorResult({ ...foreign, action: 'next', note: 'Reviewed.' }, d)],
    [
      session,
      () =>
        closeCursorResult(
          {
            ...foreign,
            action: 'abandon',
            reason: 'Stop the workflow.',
            ownerSession: session,
            surface: 'cli',
          },
          d,
        ),
    ],
    [
      session,
      () =>
        getWorkflowStepWithCursor(
          slug,
          project,
          'first',
          { label: 'changed' },
          'default',
          foreign.context,
          d,
          {},
          cursor,
        ),
    ],
    [
      'change argument',
      () =>
        closeCursorResult(
          {
            ...target,
            args: { ...pinArguments, change: change.id },
            action: 'next',
            note: 'Reviewed.',
          },
          d,
        ),
    ],
  ]
  const before = d.serialize()
  for (const [reason, run] of operations) {
    await expect(run()).rejects.toThrow(reason)
    expect(d.serialize()).toEqual(before)
  }
  const read = await getWorkflowStepWithCursor(
    slug,
    project,
    'first',
    pinArguments,
    'default',
    foreign.context,
    d,
    {},
    cursor,
  )
  expect(read.slug).toBe('first')
}

export function flowCommandContract(
  client: () => RecordLifecycleClient,
  projectId: () => string,
  seed: Seed,
  store: 'local' | 'hosted',
  localDatabase?: () => Database,
) {
  test.each(['advance', 'abandon', 'refuse'] as const)(
    'workflow services %s a lifecycle flow',
    async (verb) => {
      const d = localDatabase ? localDatabase() : migratedTestDatabase()
      const record = client()
      const pin = seed()
      try {
        const localProjectId = fixtureProjectRecordId(d)
        d.run('UPDATE project SET name=?, stack=?, settings=? WHERE record_id=?', [
          project,
          'bun',
          JSON.stringify({ docs: { protocol: 'orch-docs' } }),
          localProjectId,
        ])
        const taskFlowClient = store === 'hosted' ? setupHosted(d, projectId(), record) : undefined
        seedDefinitions(d, pin)
        const change = await open(record, projectId(), pin)
        const context = { session, taskFlowClient }
        if (verb === 'advance') await advanceFlow(d, change.number!, context)
        else if (verb === 'refuse') await refuseFlowOperations(d, change, context)
        else {
          const result = await closeCursorResult(
            {
              cursor: change.number!,
              project,
              workflow: slug,
              mode: 'default',
              context,
              action: 'abandon',
              args: pinArguments,
              reason: 'No further work.',
              surface: 'cli',
            },
            d,
          )
          expect(result.text).toContain('abandoned at step 1 first')
          expect(
            (
              await taskFlowReadStore(d, taskFlowClient, { project }).stageByHandle(
                project,
                change.number!,
              )
            )?.state,
          ).toBe('abandoned')
        }
        expect(
          (await record.getLifecycleChange(change.id, { destinationSpaceId: '' })).outcome,
        ).toBeNull()
      } finally {
        if (store === 'hosted') installRecordApiClient(null)
        if (!localDatabase) d.close()
      }
    },
  )
}
