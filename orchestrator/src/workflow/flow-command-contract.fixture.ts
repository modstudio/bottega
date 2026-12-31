import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { resolvedRecordOrigin } from '../../../shared/record-api-url.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { fixtureProjectRecordId, migratedTestDatabase } from '../database/test-database.fixture.ts'
import { rememberProjectSpace } from '../project-space-cache.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { identity } from '../record/record-api-identity.fixture.ts'
import { taskFlowWriteTarget } from '../record/record-task-flow-write-target.ts'
import { isFlowCursor } from './flow-cursor-row.ts'
import { flowCursorStore } from './flow-cursor-store.ts'
import { saveTaskFlow } from './task-flow-save.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import { hostedStage } from './task-flow-store-record.fixture.ts'
import { awaitWorkflowRuling } from './workflow-cursor.ts'
import { adoptWorkflowTask } from './workflow-cursor-adoption.ts'
import { bindCursorArguments } from './workflow-cursor-binding.ts'
import { closeCursorResult } from './workflow-cursor-close.ts'
import { ruleWorkflow } from './workflow-cursor-ruling.ts'
import type { SelectableCursorRow } from './workflow-cursor-selection.ts'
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

function setupHosted(
  d: Database,
  projectId: string,
  client: RecordLifecycleClient,
  writes: string[],
  stages: ReturnType<typeof hostedStage>[] = [],
  requests?: string[],
) {
  const memory = createMemoryRecordApiClient({ taskFlowStages: stages })
  d.run('UPDATE project SET record_id=?, settings=? WHERE name=?', [
    projectId,
    JSON.stringify({ space: 'space-a', docs: { protocol: 'orch-docs' } }),
    project,
  ])
  d.run('INSERT INTO record_install_binding(id, bound_at, record_origin) VALUES(1,?,?)', [
    'now',
    resolvedRecordOrigin(),
  ])
  rememberProjectSpace(d, project, identity.activeSpaceId!)
  const hosted = { ...memory, ...client, whoami: async () => identity }
  const counted = new Proxy(hosted, {
    get(target, key) {
      const method = Reflect.get(target, key)
      if (typeof key !== 'string' || typeof method !== 'function') return method
      return (...args: unknown[]) => {
        requests?.push(key)
        if (!/^(read|list|get|whoami|inspect|resolve)/.test(key)) writes.push(key)
        return method.apply(target, args)
      }
    },
  })
  installRecordApiClient(counted)
  return counted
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

async function addFlowChildren(
  record: RecordLifecycleClient,
  change: Awaited<ReturnType<typeof open>>,
) {
  const destination = { destinationSpaceId: '' }
  const attempts = await record.listLifecycleAttempts({ changeId: change.id }, destination)
  const target = attempts.items[0]!.id
  const id = newRecordId()
  const textId = newRecordId()
  const createdAt = new Date().toISOString()
  await record.moveLifecycleFlow(
    change.id,
    {
      session,
      epoch: change.epoch,
      texts: {
        add: [
          {
            target,
            id: textId,
            stepOrdinal: 1,
            stepSlug: 'first',
            body: 'A note held by the flow.',
            createdAt,
          },
        ],
      },
      obligations: {
        add: [
          {
            target,
            id,
            stepOrdinal: 1,
            stepSlug: 'first',
            floor: 'recorded-artifact',
            reason: 'Proof deferred.',
            sessionId: session,
            createdAt,
            requirePullRequest: false,
            expectedExitCode: 0,
            expectedStatus: 'done',
            floorDeferrable: true,
            operatorRuling: false,
          },
        ],
      },
    },
    destination,
  )
  return { id, textId }
}

async function advanceFlow(
  d: Database,
  cursor: number,
  context: FlowTestContext,
  children: Awaited<ReturnType<typeof addFlowChildren>>,
) {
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
      evidence: { artifacts: [artifact], satisfies: children.id },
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
        evidence: [{ flag: '--artifact', value: artifact }],
        satisfied: children.id,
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

type FlowTestContext = { session: string; taskFlowClient?: ReturnType<typeof setupHosted> }
type FlowTestTarget = {
  project: string
  workflow: string
  mode: string
  cursor: number
  args: typeof pinArguments
  context: FlowTestContext
}
type RefusalCase = [string, () => Promise<unknown>]

function unsupportedOperations(
  d: Database,
  row: SelectableCursorRow,
  target: FlowTestTarget,
): RefusalCase[] {
  const { cursor, context } = target
  return [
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
    ...otherUnsupportedOperations(d, row, target),
  ]
}

function otherUnsupportedOperations(
  d: Database,
  row: SelectableCursorRow,
  target: FlowTestTarget,
): RefusalCase[] {
  const { cursor, context } = target
  return [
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
      () => attachWorkflowText(target, cursor, 'A complete working note.', context, d),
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
  ]
}

function flowOwnershipRefusals(
  d: Database,
  target: FlowTestTarget,
  foreign: FlowTestTarget,
  changeId: string,
): RefusalCase[] {
  const { cursor } = target
  return [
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
            args: { ...pinArguments, change: changeId },
            action: 'next',
            note: 'Reviewed.',
          },
          d,
        ),
    ],
  ]
}

async function refuseFlowOperations(
  d: Database,
  change: Awaited<ReturnType<typeof open>>,
  context: FlowTestContext,
  writes: string[],
) {
  const cursor = change.number!
  const row = (await taskFlowReadStore(d, context.taskFlowClient, { project }).stageByHandle(
    project,
    cursor,
  ))!
  const identity = { project, workflow: slug, mode: 'default' }
  const target = { ...identity, cursor, args: pinArguments, context }
  const foreign = { ...target, context: { ...context, session: 'foreign' } }
  const operations = [
    ...unsupportedOperations(d, row, target),
    ...flowOwnershipRefusals(d, target, foreign, change.id),
  ]
  const before = d.serialize()
  for (const [reason, run] of operations) {
    await expect(run()).rejects.toThrow(reason)
    expect(d.serialize()).toEqual(before)
    expect(writes).toEqual([])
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

async function refuseWaitingFlow(
  d: Database,
  change: Awaited<ReturnType<typeof open>>,
  context: FlowTestContext,
  record: RecordLifecycleClient,
  writes: string[],
) {
  const cursor = change.number!
  const target = { project, workflow: slug, mode: 'default', cursor, context, args: pinArguments }
  const row = await taskFlowReadStore(d, context.taskFlowClient, { project }).stageByHandle(
    project,
    cursor,
  )
  if (!isFlowCursor(row) || !row.attempt_id)
    throw new Error('fixture flow is missing its first attempt')
  const destination = { destinationSpaceId: '' }
  const waiting = await record.moveLifecycleFlow(
    change.id,
    {
      epoch: change.epoch,
      session,
      wait: { attemptId: row.attempt_id, name: 'ruling', payload: { question: 'Which choice?' } },
    },
    destination,
  )
  const before = d.serialize()
  await expect(
    getWorkflowStepWithCursor(
      slug,
      project,
      'first',
      pinArguments,
      'default',
      context,
      d,
      {},
      cursor,
    ),
  ).rejects.toThrow('does not support serve while awaiting a ruling')
  await expect(
    closeCursorResult({ ...target, action: 'next', note: 'Reviewed.' }, d),
  ).rejects.toThrow('does not support next while awaiting a ruling')
  await expect(
    closeCursorResult({ ...target, action: 'abandon', reason: 'Stop here.', surface: 'cli' }, d),
  ).rejects.toThrow('does not support abandon while awaiting a ruling')
  expect(d.serialize()).toEqual(before)
  expect(writes).toEqual([])
  const attempts = await record.listLifecycleAttempts({ changeId: change.id }, destination)
  expect(attempts.items).toEqual([waiting.attempt!])
}

async function proveFlowSave(d: Database, number: number, context: FlowTestContext) {
  const reads = taskFlowReadStore(d, context.taskFlowClient, { project })
  const row = await reads.stageByHandle(project, number)
  if (!isFlowCursor(row)) throw new Error('fixture flow is missing')
  const target = taskFlowWriteTarget(row, d)
  const at = new Date().toISOString()
  const stage = { id: row.record_id, expectedRevision: row.revision }
  const payload = {
    requestId: row.record_id,
    stages: [{ ...stage, values: { arguments: { label: 'edited' }, updatedAt: at } }],
  }
  const events: string[] = []
  await expect(
    saveTaskFlow('stage-update', [payload], { target, client: context.taskFlowClient }),
  ).rejects.toThrow('batch of stage-update writes')
  const after = await saveTaskFlow('stage-update', payload, {
    target,
    client: context.taskFlowClient,
    settled: (result) => {
      expect(result!.revisions[row.record_id]).toBeGreaterThan(row.revision)
      events.push('settled')
      return undefined
    },
    between: () => {
      events.push('between')
    },
    before: () => {
      events.push('before')
    },
    after: (_store, result) => {
      events.push('after')
      return result.revisions[row.record_id]!
    },
  })
  expect(events).toEqual(['settled', 'between', 'before', 'after'])
  const reread = (await reads.stageByRecordId(row.record_id))!
  expect(after).toBe(reread.revision)
  await expect(
    saveTaskFlow(
      'stage-update',
      {
        ...payload,
        stages: [{ ...stage, values: { arguments: { label: 'stale edit' }, updatedAt: at } }],
      },
      { target, client: context.taskFlowClient },
    ),
  ).rejects.toMatchObject({ code: 'lifecycle_step_stale' })
  const done = await saveTaskFlow(
    'abandon',
    {
      requestId: row.record_id,
      stage: {
        id: row.record_id,
        expectedRevision: reread.revision,
        values: { state: 'abandoned', updatedAt: at },
      },
    },
    { target: taskFlowWriteTarget(reread, d), client: context.taskFlowClient },
  )
  expect(done.revisions).toEqual({})
}

async function expectMissingReads(
  d: Database,
  client: ReturnType<typeof setupHosted>,
  requests: string[],
) {
  const absentId = '01990000-0000-7000-8000-000000029069'
  const reads = taskFlowReadStore(d, client, { project })
  expect(await reads.stageByHandle(project, 999)).toBeNull()
  expect(requests.splice(0)).toEqual(['whoami', 'listTaskFlowStages', 'listLifecycleChanges'])
  expect(await reads.stageByRecordId(absentId)).toBeNull()
  expect(requests.splice(0)).toEqual(['readTaskFlowStage', 'getLifecycleChange'])
  expect(await taskFlowReadStore(d, client).stageByRecordId(absentId)).toBeNull()
  expect(requests.splice(0)).toEqual(['readTaskFlowStage'])
}

async function cursorCommandRequests(d: Database, pin: Pin, client: RecordLifecycleClient) {
  const projectId = fixtureProjectRecordId(d)
  d.run('UPDATE project SET name=?, stack=? WHERE record_id=?', [project, 'bun', projectId])
  seedDefinitions(d, pin)
  const cursor = hostedStage({ taskless: true, projectId })
  Object.assign(cursor.stage, {
    workflow: slug,
    sessionId: session,
    arguments: pinArguments,
    activeSlug: 'first',
    workflowVersionId: pin.workflowVersionId,
    catalogueVersionId: pin.catalogueVersionId,
    autonomy: null,
    stepTexts: [],
    textCopies: [],
    obligations: [],
    totalSteps: 3,
  })
  const requests: string[] = []
  const taskFlowClient = setupHosted(d, projectId, client, [], [cursor], requests)
  const context = { session, taskFlowClient }
  const target = { project, workflow: slug, mode: 'default', cursor: cursor.stage.number, context }
  try {
    await getWorkflowStepWithCursor(
      slug,
      project,
      'first',
      pinArguments,
      'default',
      context,
      d,
      {},
      target.cursor,
    )
    const serve = requests.splice(0)
    await closeCursorResult(
      {
        ...target,
        action: 'next',
        args: pinArguments,
        note: 'The review succeeded.',
        evidence: { artifacts: [artifact] },
        floorPorts: { resolveCommit: () => artifact },
        outcome: 'skip',
      },
      d,
    )
    const next = requests.splice(0)
    await closeCursorResult(
      {
        ...target,
        action: 'abandon',
        args: pinArguments,
        reason: 'Stop here.',
        surface: 'cli',
      },
      d,
    )
    const abandon = requests.splice(0)
    await expectMissingReads(d, taskFlowClient, requests)
    return { serve, next, abandon }
  } finally {
    installRecordApiClient(null)
  }
}

function cursorRequestContract(
  client: () => RecordLifecycleClient,
  localDatabase: () => Database,
  seed: Seed,
) {
  test('cursor step, next and abandon retain their record request counts', async () => {
    const { serve, next, abandon } = await cursorCommandRequests(localDatabase(), seed(), client())
    const handle = ['whoami', 'listTaskFlowStages']
    const stage = 'readTaskFlowStage'
    expect(serve).toEqual([...handle, ...handle, 'whoami', 'updateTaskFlowStage', stage, stage])
    expect(next).toEqual([
      ...handle,
      ...handle,
      stage,
      stage,
      stage,
      'whoami',
      'advanceTaskFlow',
      stage,
      stage,
    ])
    expect(abandon).toEqual([
      ...handle,
      ...handle,
      stage,
      stage,
      stage,
      'whoami',
      'abandonTaskFlow',
      'whoami',
    ])
  })
}

export function flowCommandContract(
  client: () => RecordLifecycleClient,
  projectId: () => string,
  seed: Seed,
  store: 'local' | 'hosted',
  localDatabase?: () => Database,
) {
  if (localDatabase) cursorRequestContract(client, localDatabase, seed)
  test.each(['advance', 'abandon', 'refuse', 'save'] as const)(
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
        const writes: string[] = []
        const taskFlowClient =
          store === 'hosted' ? setupHosted(d, projectId(), record, writes) : undefined
        seedDefinitions(d, pin)
        const change = await open(record, projectId(), pin)
        const context = { session, taskFlowClient }
        if (verb === 'advance') {
          const children = await addFlowChildren(record, change)
          const row = await taskFlowReadStore(d, taskFlowClient, { project }).stageByRecordId(
            change.id,
          )
          if (!isFlowCursor(row)) throw new Error('fixture flow is missing')
          const reads = taskFlowReadStore(d, taskFlowClient, row)
          expect(await reads.textRecordIdsForStage(change.id)).toEqual([children.textId])
          expect(await reads.openObligationRecordIds(change.id)).toEqual([children.id])
          await advanceFlow(d, change.number!, context, children)
        } else if (verb === 'refuse') {
          await refuseFlowOperations(d, change, context, writes)
          await refuseWaitingFlow(d, change, context, record, writes)
        } else if (verb === 'save') await proveFlowSave(d, change.number!, context)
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
