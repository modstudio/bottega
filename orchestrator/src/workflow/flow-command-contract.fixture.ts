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
import type { RecordQuestionClient } from '../record/record-api-client-question.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import { identity } from '../record/record-api-identity.fixture.ts'
import { taskFlowWriteTarget } from '../record/record-task-flow-write-target.ts'
import {
  clearSessionPrompt,
  markSessionPrompt,
  sessionPromptMarkerPath,
} from '../session/session-prompt-marker.ts'
import { isFlowCursor } from './flow-cursor-row.ts'
import { flowCursorStore } from './flow-cursor-store.ts'
import { flowTreeCommandCases, proveShippingFlow } from './flow-shipping-contract.fixture.ts'
import { flowTaskContract } from './flow-task-contract.fixture.ts'
import { saveTaskFlow } from './task-flow-save.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import { hostedStage } from './task-flow-store-record.fixture.ts'
import { adoptWorkflowTask } from './workflow-cursor-adoption.ts'
import { bindCursorArguments } from './workflow-cursor-binding.ts'
import { closeCursorResult } from './workflow-cursor-close.ts'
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

export function seedDefinitions(d: Database, pin: Pin) {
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

export function setupHosted(
  d: Database,
  projectId: string,
  client: RecordLifecycleClient & Pick<RecordTaskFlowClient, 'readTaskFlowText'>,
  writes: string[],
  stages: ReturnType<typeof hostedStage>[] = [],
  requests?: string[],
  questions?: RecordQuestionClient,
) {
  const memory = createMemoryRecordApiClient({ taskFlowStages: stages })
  d.run('UPDATE project SET record_id=?, settings=? WHERE name=?', [
    projectId,
    JSON.stringify({ space: 'space-a', docs: { protocol: 'orch-docs' } }),
    project,
  ])
  d.run(
    'INSERT OR REPLACE INTO record_install_binding(id, bound_at, record_origin) VALUES(1,?,?)',
    ['now', resolvedRecordOrigin()],
  )
  rememberProjectSpace(d, project, identity.activeSpaceId!)
  const hosted = { ...memory, ...client, ...questions, whoami: async () => identity }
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

export async function open(
  client: RecordLifecycleClient,
  projectId: string,
  pin: Pin,
  owner = session,
  args: Record<string, string> = pinArguments,
  shippingKey?: string,
) {
  const destination = { destinationSpaceId: '' }
  const opened = await client.openLifecycleFlow(
    { projectId, session: owner, machine: 'fixture-machine' },
    destination,
  )
  const change = shippingKey
    ? await client.assignLifecycleFlow(
        { id: opened.id, taskKey: shippingKey, kind: 'fix', session: owner, epoch: opened.epoch },
        destination,
      )
    : opened
  const pinnedSteps = shippingKey
    ? steps.map((step) => ({ ...step, lifecycle: 'review' as const }))
    : steps
  const flow = flowCursorStore(client, destination, { project, taskRecordId: null }, () => ({
    workflow: { slug, version: 1 },
    catalogue: { version: 1 },
    mode: { slug: 'default' },
    steps: pinnedSteps,
  }))
  await flow.start(change, { ...pin, arguments: args, stepPlan: null }, pinnedSteps[0]!)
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
  const copyId = newRecordId()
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
          {
            target,
            id: copyId,
            stepOrdinal: 1,
            stepSlug: 'first',
            body: 'A note copied to a document.',
            createdAt,
          },
        ],
      },
      copies: [
        {
          id: newRecordId(),
          target,
          workflowTextRecordId: copyId,
          taskDocumentReference: 'DEV-1/1',
          copiedAt: createdAt,
        },
      ],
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
  return { id, textId, copyId }
}

async function expectFlowChildren(
  reads: ReturnType<typeof taskFlowReadStore>,
  changeId: string,
  children: Awaited<ReturnType<typeof addFlowChildren>>,
) {
  const texts = [children.textId, children.copyId].sort()
  expect((await reads.textRecordIdsForStage(changeId)).sort()).toEqual(texts)
  expect((await reads.textsForStage(changeId)).map(({ body }) => body).sort()).toEqual([
    'A note copied to a document.',
    'A note held by the flow.',
  ])
  expect(await reads.copiedTextRecordIdsForStage(changeId)).toEqual([children.copyId])
  expect(await reads.openObligationRecordIds(changeId)).toEqual([children.id])
  // Another record's children never come from this flow.
  expect(await reads.textRecordIdsForStage(newRecordId())).toEqual([])
}

async function refuseUnreadableFlows(
  d: Database,
  record: RecordLifecycleClient,
  change: Awaited<ReturnType<typeof open>>,
  pin: Pin,
  client?: ReturnType<typeof setupHosted>,
) {
  d.run('INSERT INTO project(record_id,name,path,stack,settings) VALUES (?,?,?,?,?)', [
    newRecordId(),
    'other',
    '/fixture/other',
    'bun',
    JSON.stringify({ space: 'space-a' }),
  ])
  expect(
    await taskFlowReadStore(d, client, { project: 'other' }).stageByRecordId(change.id),
  ).toBeNull()
  const reads = taskFlowReadStore(d, client, { project })
  const keyed = await open(record, change.projectId, pin)
  await record.assignLifecycleFlow(
    { id: keyed.id, taskKey: 'DEV-404', kind: 'feature', session, epoch: keyed.epoch },
    { destinationSpaceId: '' },
  )
  const unresolved = { project, workflowKey: 'DEV-404', taskRecordId: null }
  await expect(taskFlowReadStore(d, client, unresolved).stageByRecordId(keyed.id)).rejects.toThrow(
    'flow task DEV-404 in project fixture is unresolved',
  )
  const save = (value: unknown) =>
    d.run('UPDATE workflow_version SET definition=? WHERE record_id=?', [
      JSON.stringify(value),
      pin.workflowVersionId,
    ])
  save({ ...definition, modes: [{ ...definition.modes[0], slug: 'renamed' }] })
  await expect(reads.stageByRecordId(change.id)).rejects.toThrow('has no mode "default"')
  save(definition)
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

/** The commit lookup runs between the stale check and the write, so it stands in for a rival. */
async function refuseChangedAttempt(
  d: Database,
  record: RecordLifecycleClient,
  change: Awaited<ReturnType<typeof open>>,
) {
  const destination = { destinationSpaceId: '' }
  const attempt = (await record.listLifecycleAttempts({ changeId: change.id }, destination))
    .items[0]!
  let rival: Promise<unknown> | undefined
  await expect(
    closeCursorResult(
      {
        cursor: change.number!,
        project,
        workflow: slug,
        mode: 'default',
        context: { session },
        action: 'next',
        args: pinArguments,
        note: 'Reviewed the change.',
        evidence: { artifacts: [artifact] },
        floorPorts: {
          resolveCommit: () => {
            Bun.sleepSync(2)
            rival ??= record.moveLifecycleFlow(
              change.id,
              {
                epoch: change.epoch,
                session,
                record: {
                  attemptId: attempt.id,
                  outputs: [{ event: 'argument-rebound', at: 'now' }],
                },
              },
              destination,
            )
            return artifact
          },
        },
        outcome: 'skip',
      },
      d,
    ),
  ).rejects.toMatchObject({ code: 'lifecycle_step_stale' })
  await rival
  const after = await record.listLifecycleAttempts({ changeId: change.id }, destination)
  expect(after.items.map(({ id, status }) => [id, status])).toEqual([[attempt.id, 'running']])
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

function otherUnsupportedOperations(
  d: Database,
  row: SelectableCursorRow,
  target: FlowTestTarget,
): RefusalCase[] {
  const { context } = target
  return [
    [
      'does not support handoff',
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
      'does not support repin',
      () =>
        repinWorkflowCursor({ row, reason: 'Use the current definition.', context, database: d }),
    ],
    [
      'does not support adoption',
      () => adoptWorkflowTask(row, 'DEV-999', null, d, context.taskFlowClient),
    ],
  ]
}

function flowOwnershipRefusals(
  d: Database,
  target: FlowTestTarget,
  foreign: FlowTestTarget,
  change: Awaited<ReturnType<typeof open>>,
): RefusalCase[] {
  const { cursor } = target
  const held = `held by session ${session} until ${change.leaseUntil}`
  return [
    [
      held,
      () => attachWorkflowText(target, cursor, 'A complete working note.', foreign.context, d),
    ],
    [
      held,
      () =>
        closeCursorResult(
          {
            ...foreign,
            action: 'next',
            note: 'Reviewed.',
            outcome: 'skip',
            evidence: { artifacts: [artifact] },
            floorPorts: {
              resolveCommit: () => {
                throw new Error('a floor was checked before the flow holder')
              },
            },
          },
          d,
        ),
    ],
    [
      held,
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
      held,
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
    ...otherUnsupportedOperations(d, row, target),
    ...flowOwnershipRefusals(d, target, foreign, change),
  ]
  const before = d.serialize()
  for (const [reason, run] of operations) {
    await expect(run()).rejects.toThrow(reason)
    expect(d.serialize()).toEqual(before)
    expect(writes).toEqual([])
  }
  expect(
    await bindCursorArguments(
      { project, cursorRecordId: row.record_id, worktree: '/fixture/tree' },
      d,
      context.taskFlowClient,
    ),
  ).toMatchObject({
    action: 'refused',
    warning: expect.stringContaining('does not support rebind'),
  })
  expect(d.serialize()).toEqual(before)
  expect(writes).toEqual([])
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

function assignmentContract(
  client: () => RecordLifecycleClient,
  projectId: () => string,
  seed: Seed,
  expire: (id: string) => void,
  store: 'local' | 'hosted',
  localDatabase?: () => Database,
) {
  flowTaskContract(project, async (use) => {
    const database = localDatabase?.() ?? migratedTestDatabase()
    const record = client()
    const id = projectId()
    const pin = seed()
    try {
      database.run('UPDATE project SET name=?, stack=? WHERE record_id=?', [
        project,
        'bun',
        fixtureProjectRecordId(database),
      ])
      if (store === 'hosted') setupHosted(database, id, record, [])
      seedDefinitions(database, pin)
      await use({
        database,
        record,
        projectId: id,
        pin,
        expire,
        open: (owner) => open(record, id, pin, owner),
        hosted: store === 'hosted',
        setHostedCursor: (cursor) => setupHosted(database, id, record, [], [cursor]),
      })
    } finally {
      if (store === 'hosted') installRecordApiClient(null)
      if (!localDatabase) database.close()
    }
  })
}

const finishedCommandOutcome = (verb: string) => (verb === 'advance' ? 'done' : null)

const verbs = [
  'advance',
  'abandon',
  'refuse',
  'save',
  'take attach',
  'take next',
  'take abandon',
  'take released',
] as const

export function flowCommandContract(
  client: () => RecordLifecycleClient,
  projectId: () => string,
  seed: Seed,
  expire: (id: string) => void,
  store: 'local' | 'hosted',
  localDatabase?: () => Database,
) {
  if (localDatabase) cursorRequestContract(client, localDatabase, seed)
  assignmentContract(client, projectId, seed, expire, store, localDatabase)
  namedShippingFlowContract(client, projectId, seed, store, localDatabase)
  test.each(localDatabase ? [...verbs, 'race' as const] : verbs)(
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
        markSessionPrompt(session)
        const marker = sessionPromptMarkerPath(session)
        expect(await Bun.file(marker).exists()).toBeTrue()
        if (verb === 'advance') {
          const children = await addFlowChildren(record, change)
          const row = await taskFlowReadStore(d, taskFlowClient, { project }).stageByRecordId(
            change.id,
          )
          if (!isFlowCursor(row)) throw new Error('fixture flow is missing')
          const reads = taskFlowReadStore(d, taskFlowClient, row)
          await expectFlowChildren(reads, change.id, children)
          await advanceFlow(d, change.number!, context, children)
        } else if (verb === 'refuse') {
          await refuseFlowOperations(d, change, context, writes)
          await refuseUnreadableFlows(d, record, change, pin, taskFlowClient)
        } else if (verb === 'save') {
          await proveFlowSave(d, change.number!, context)
        } else if (verb === 'race') await refuseChangedAttempt(d, record, change)
        else if (verb.startsWith('take ')) {
          if (verb === 'take released')
            await record.releaseLifecycleLease(
              change.id,
              { session, epoch: change.epoch },
              { destinationSpaceId: '' },
            )
          else expire(change.id)
          await takeoverCommand({ d, record, change, context, verb })
        } else {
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
        await expectMarkerAfterCommand(verb, marker)
        expect(
          (await record.getLifecycleChange(change.id, { destinationSpaceId: '' })).outcome,
        ).toBe(finishedCommandOutcome(verb))
      } finally {
        clearSessionPrompt(session)
        if (store === 'hosted') installRecordApiClient(null)
        if (!localDatabase) d.close()
      }
    },
  )
}

async function expectMarkerAfterCommand(verb: string, marker: string) {
  if (['advance', 'abandon', 'take attach', 'take next', 'take abandon'].includes(verb))
    expect(await Bun.file(marker).exists()).toBeFalse()
}

async function takeoverCommand({
  d,
  record,
  change,
  context,
  verb,
}: {
  d: Database
  record: RecordLifecycleClient
  change: Awaited<ReturnType<typeof open>>
  context: FlowTestContext
  verb: string
}) {
  const destination = { destinationSpaceId: '' }
  const cursor = change.number!
  const expired = await record.getLifecycleChange(change.id, destination)
  const notices: string[] = []
  const foreign = {
    ...context,
    session: 'foreign',
    flowTakeoverNotice: (line: string) => notices.push(line),
  }
  const target = { project, workflow: slug, mode: 'default', cursor, args: pinArguments }
  const attached = 'The reviewed option has supporting evidence.'
  const attach = (caller: FlowTestContext) =>
    attachWorkflowText(target, cursor, attached, caller, d)
  const step = (args: Record<string, string>) =>
    getWorkflowStepWithCursor(slug, project, 'first', args, 'default', foreign, d, {}, cursor)
  const advance = (token: string) =>
    closeCursorResult(
      {
        ...target,
        context: foreign,
        action: 'next',
        note: 'Reviewed the change.',
        outcome: 'skip',
        evidence: { artifacts: [token] },
        floorPorts: { resolveCommit: () => artifact },
      },
      d,
    )
  const read = await step(pinArguments)
  expect(read.slug).toBe('first')
  expect(await record.getLifecycleChange(change.id, destination)).toEqual(expired)
  if (verb === 'take attach') {
    const token = await attach(foreign)
    expect(token).toStartWith('attached-text:')
    expect(await attach(foreign)).toBe(token)
    const { items } = await record.listLifecycleStepTexts({ changeId: change.id }, destination)
    expect(items).toMatchObject([{ body: attached, stepSlug: 'first' }])
    await expect(attach(context)).rejects.toThrow('held by session foreign until')
    await expect(advance(token)).resolves.toMatchObject({ stepSlug: 'last' })
  } else if (verb === 'take next') {
    notices.push((await advance(artifact)).text)
  } else if (verb === 'take abandon') {
    notices.push(
      (
        await closeCursorResult(
          {
            ...target,
            context: foreign,
            action: 'abandon',
            reason: 'Stop here.',
            surface: 'cli',
          },
          d,
        )
      ).text,
    )
  } else {
    notices.push((await step({ label: 'taken' })).notice)
  }
  expect(notices.join('\n')).toContain(
    verb === 'take released'
      ? `Took over flow ${cursor} after its lease was released.`
      : `Took over flow ${cursor} from session ${session}, whose hold ended at ${expired.leaseUntil}.`,
  )
  expect((await record.getLifecycleChange(change.id, destination)).epoch).toBe(change.epoch + 1)
}

function namedShippingFlowContract(
  client: () => RecordLifecycleClient,
  projectId: () => string,
  seed: Seed,
  store: 'local' | 'hosted',
  localDatabase?: () => Database,
) {
  flowTreeCommandCases(async (use) => {
    const d = localDatabase?.() ?? migratedTestDatabase()
    const record = client()
    const pin = seed()
    const id = projectId()
    try {
      d.run('UPDATE project SET name=?, stack=?, settings=? WHERE record_id=?', [
        project,
        'bun',
        JSON.stringify({ docs: { protocol: 'orch-docs' } }),
        fixtureProjectRecordId(d),
      ])
      const taskFlowClient = store === 'hosted' ? setupHosted(d, id, record, []) : undefined
      seedDefinitions(d, pin)
      const fixture = {
        d,
        record,
        project,
        session,
        taskFlowClient,
        open: (args: Record<string, string>, key?: string) =>
          open(record, id, pin, session, args, key),
      }
      await use({
        ...fixture,
        ship: () => proveShippingFlow({ ...fixture, pin, definition, steps, slug, artifact }),
      })
    } finally {
      if (store === 'hosted') installRecordApiClient(null)
      if (!localDatabase) d.close()
    }
  })
}
