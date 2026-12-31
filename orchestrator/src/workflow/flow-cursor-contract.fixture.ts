import { expect, test } from 'bun:test'
import type { LifecycleFlowPin } from '../../../shared/lifecycle-contract.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { fixtureProjectRecordId, migratedTestDatabase } from '../database/test-database.fixture.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import type { FlowCursorRow } from './flow-cursor-row.ts'
import { flowCursorStore } from './flow-cursor-store.ts'
import { taskFlowLocalWrite } from './task-flow-local-write.ts'
import { sqliteTaskFlowReadStore } from './task-flow-store-sqlite.ts'
import {
  type TaskFlowIntentInput,
  type TaskFlowListedStageRow,
  type TaskFlowStageCursorRow,
  workflowStageInsert,
} from './task-flow-store-types.ts'
import { currentStepActivatedAt } from './workflow-cursor-trail.ts'
import { cursorOwnerAfter } from './workflow-cursor-transition.ts'

const destination = { destinationSpaceId: '' }
const workflow = { slug: 'flow-contract', version: 1 }
const definition = {
  workflow,
  catalogue: { version: 1 },
  mode: { slug: 'default' },
  steps: [
    { slug: 'first' },
    { slug: 'optional' },
    { slug: 'review', lifecycle: 'review' as const },
    { slug: 'last' },
  ],
}
const session = 'cursor-contract'
const project = 'run-fixture'
const machine = 'cursor-contract-machine'
const stamp = (n: number) => new Date(Date.UTC(2030, 0, 1) + n * 10).toISOString()

function comparable(row: TaskFlowStageCursorRow) {
  const {
    id,
    updated_at,
    revision,
    args,
    closed,
    step_plan,
    attempt_id,
    position,
    definition: pinnedDefinition,
    open_stage_count,
    parent_flow_record_id,
    question_number,
    ...columns
  } = row as TaskFlowStageCursorRow & Partial<FlowCursorRow & TaskFlowListedStageRow>
  return {
    ...columns,
    args: JSON.parse(args),
    closed: JSON.parse(closed),
    step_plan: JSON.parse(step_plan ?? 'null'),
  }
}

function seedVersions(database: ReturnType<typeof migratedTestDatabase>, pin: LifecycleFlowPin) {
  const workflowId = newRecordId()
  const catalogueId = newRecordId()
  database.run('INSERT INTO workflow(record_id,slug,created_at) VALUES (?,?,?)', [
    workflowId,
    workflow.slug,
    stamp(0),
  ])
  database.run(
    "INSERT INTO workflow_version(record_id,workflow_record_id,n,status,definition,author,reason,created_at) VALUES (?,?,1,'production','{}','test','contract',?)",
    [pin.workflowVersionId, workflowId, stamp(0)],
  )
  database.run('INSERT INTO step_catalogue(record_id,slug,created_at) VALUES (?,?,?)', [
    catalogueId,
    'flow-contract',
    stamp(0),
  ])
  database.run(
    "INSERT INTO step_catalogue_version(record_id,catalogue_record_id,n,status,definition,author,reason,created_at) VALUES (?,?,1,'production','{}','test','contract',?)",
    [pin.catalogueVersionId, catalogueId, stamp(0)],
  )
}

async function setup(client: RecordLifecycleClient, projectId: string, versions: LifecycleFlowPin) {
  const database = migratedTestDatabase()
  try {
    const cursorProject = fixtureProjectRecordId(database)
    const pin = {
      ...versions,
      arguments: { branch: 'one' },
      stepPlan: { optional: 'off' as const },
    }
    seedVersions(database, pin)
    const opened = await client.openLifecycleFlow({ projectId, session, machine }, destination)
    const taskKey = `DEV-CURSOR-${opened.id}`
    const change = await client.assignLifecycleFlow(
      { id: opened.id, session, epoch: opened.epoch, taskKey, kind: 'feature' },
      destination,
    )
    const flow = flowCursorStore(client, destination, { project, taskRecordId: null }, (pinned) => {
      expect(pinned.workflowVersionId).toBe(pin.workflowVersionId)
      expect(pinned.catalogueVersionId).toBe(pin.catalogueVersionId)
      return definition
    })
    expect(await flow.read(change.id)).toBeNull()
    const first = await flow.start(change, pin, definition.steps[0]!)
    expect(first.attempt?.stage).toBe('open')
    expect(await flow.start(change, pin, definition.steps[0]!)).toEqual(first)
    const cursor = taskFlowLocalWrite(database)
    const readCursor = () => sqliteTaskFlowReadStore(database).stageByRecordId(change.id)
    const stageInsert = workflowStageInsert({
      id: change.id,
      flowRecordId: newRecordId(),
      projectId: cursorProject,
      workflow: workflow.slug,
      mode: definition.mode.slug,
      workflowKey: taskKey,
      instanceId: '',
      sessionId: cursorOwnerAfter('compose', null, session),
      workflowVersionId: pin.workflowVersionId,
      catalogueVersionId: pin.catalogueVersionId,
      arguments: pin.arguments,
      activeSlug: 'first',
      autonomy: null,
      totalSteps: definition.steps.length,
      stepPlan: pin.stepPlan,
      openedMachineId: newRecordId(),
      createdAt: change.createdAt,
    })
    cursor.write(
      'compose',
      {
        requestId: newRecordId(),
        stageInsert: { ...stageInsert, openedMachineId: null!, lastAdvancedMachineId: null! },
      },
      { stage: { id: change.id, number: change.number! }, revisions: { [change.id]: 1 } },
    )
    return { database, cursor, readCursor, flow, id: change.id }
  } catch (error) {
    database.close()
    throw error
  }
}

type Setup = Awaited<ReturnType<typeof setup>>
type Intent = 'advance' | 'abandon' | 'await-ruling' | 'stage-update'
type Values = TaskFlowIntentInput<'advance'>['stage']['values']

function payload<K extends Intent>(
  intent: K,
  row: TaskFlowStageCursorRow,
  values: Values,
): TaskFlowIntentInput<K> {
  const stage = { id: row.record_id, expectedRevision: row.revision, values }
  const requestId = newRecordId()
  return (
    intent === 'stage-update' ? { requestId, stages: [stage] } : { requestId, stage }
  ) as TaskFlowIntentInput<K>
}

function flowWrite(intent: Intent, row: TaskFlowStageCursorRow, values: Values) {
  switch (intent) {
    case 'advance':
      return { intent, payload: payload(intent, row, values) }
    case 'abandon':
      return { intent, payload: payload(intent, row, values) }
    case 'await-ruling':
      return { intent, payload: payload(intent, row, values) }
    case 'stage-update':
      return { intent, payload: payload(intent, row, values) }
  }
}

async function apply<K extends Intent>(stores: Setup, intent: K, values: Values) {
  const { cursor, readCursor, flow, id } = stores
  const before = (await flow.read(id))!
  const oracle = (await readCursor())!
  expect(comparable(before)).toEqual(comparable(oracle))
  const write = flowWrite(intent, before, values)
  cursor.write(intent, payload(intent, oracle, values))
  await flow.write(before, write)
  const after = (await flow.read(id))!
  const expected = (await readCursor())!
  expect(comparable(after)).toEqual(comparable(expected))
  expect(after.id).toBe(after.position.change.number!)
  expect(after.revision).toBe(Date.parse(after.updated_at))
  expect(after.revision).toBeGreaterThan(before.revision)
  expect(expected.revision).toBe(oracle.revision + 1)
  expect(expected.updated_at > oracle.updated_at).toBe(true)
  expect(currentStepActivatedAt(after, 'flow')).toBe(currentStepActivatedAt(expected, 'cursor'))
  await flow.write(before, write)
  expect(await flow.read(id)).toEqual(after)
  return { before, after, write }
}

function note(n: number, slug: string, t: number, detail = {}) {
  return { n, slug, note: slug, at: stamp(t), ...detail }
}

function rebound(oldValue: string, newValue: string, t: number) {
  return { event: 'argument-rebound', name: 'branch', oldValue, newValue, at: stamp(t) }
}

async function advanceAndReturn(stores: Setup, trail: unknown[]) {
  trail.push(
    note(1, 'first', 1),
    note(2, 'optional', 1, { skipped: { step: 'first', outcome: ['yes'] } }),
  )
  const values = {
    state: 'running' as const,
    activeSlug: 'review',
    activeOrdinal: 2,
    closedStepNotes: trail,
    updatedAt: stamp(1),
  }
  const { before, after } = await apply(stores, 'advance', values)
  expect(after.position.attempt?.stage).toBe('review')
  expect(after.position.attempt?.idempotencyKey).toBe(`workflow:${before.attempt_id}:review`)
  await expect(
    stores.flow.write(before, {
      intent: 'advance',
      payload: payload('advance', before, { ...values, closedStepNotes: [note(1, 'first', 1)] }),
    }),
  ).rejects.toMatchObject({ code: 'lifecycle_step_stale' })
  expect(await stores.flow.read(stores.id)).toEqual(after)
  trail.push(note(3, 'review', 2, { reentered: { to: 'first', pass: 2 } }))
  const returned = await apply(stores, 'advance', {
    state: 'running',
    activeSlug: 'first',
    activeOrdinal: 0,
    closedStepNotes: trail,
    updatedAt: stamp(2),
  })
  expect(returned.after.position.attempt?.stage).toBe('review')
}

async function parkAndAnswer(stores: Setup, trail: unknown[]) {
  trail.push(rebound('one', 'two', 3))
  const { before } = await apply(stores, 'await-ruling', {
    state: 'awaiting-ruling',
    question: 'Proceed?',
    arguments: { branch: 'two' },
    closedStepNotes: trail,
    updatedAt: stamp(3),
  })
  const replaced = await apply(stores, 'await-ruling', {
    state: 'awaiting-ruling',
    question: 'Revised question?',
    updatedAt: stamp(3.1),
  })
  await expect(
    stores.flow.write(replaced.before, {
      intent: 'await-ruling',
      payload: payload('await-ruling', replaced.before, {
        state: 'awaiting-ruling',
        question: 'Stale replacement?',
        updatedAt: stamp(4),
      }),
    }),
  ).rejects.toMatchObject({ code: 'lifecycle_step_stale' })
  expect(await stores.flow.read(stores.id)).toEqual(replaced.after)
  await apply(stores, 'stage-update', { state: 'running', question: null, updatedAt: stamp(4) })
  trail.push(rebound('two', 'served', 4.5))
  await apply(stores, 'stage-update', {
    activeOrdinal: 0,
    activeSlug: 'first',
    state: 'running',
    question: null,
    arguments: { branch: 'served' },
    closedStepNotes: trail,
    updatedAt: stamp(4.5),
  })
  trail.push(rebound('served', 'three', 5))
  const { after } = await apply(stores, 'stage-update', {
    arguments: { branch: 'three' },
    closedStepNotes: trail,
    updatedAt: stamp(5),
  })
  await expect(
    stores.flow.write(before, {
      intent: 'stage-update',
      payload: payload('stage-update', before, {
        arguments: { branch: 'stale' },
        updatedAt: stamp(5),
      }),
    }),
  ).rejects.toMatchObject({ code: 'lifecycle_step_stale' })
  expect(await stores.flow.read(stores.id)).toEqual(after)
  await apply(stores, 'stage-update', {
    arguments: { branch: 'three', change: '42' },
    updatedAt: stamp(6),
  })
}

async function refuseUnsupportedWrites(stores: Setup) {
  const row = (await stores.flow.read(stores.id))!
  for (const intent of ['handoff', 'repin', 'attach-text'] as const)
    expect(() => stores.flow.write(row, { intent })).toThrow(intent)
  for (const [name, values] of [
    ['workflow key', { workflowKey: 'DEV-OTHER' }],
    ['step', { state: 'running' as const, question: null, activeSlug: 'last' }],
    ['project', { project: 'other' }],
  ] as const)
    expect(() =>
      stores.flow.write(row, {
        intent: 'stage-update',
        payload: payload('stage-update', row, { ...values, updatedAt: stamp(9) }),
      }),
    ).toThrow(name)
  expect(() =>
    stores.flow.write(row, {
      intent: 'stage-update',
      payload: payload('stage-update', row, { closedStepNotes: [], updatedAt: stamp(9) }),
    }),
  ).toThrow('lifecycle step')
  expect(await stores.flow.read(stores.id)).toEqual(row)
}

function onePerPage(client: RecordLifecycleClient): RecordLifecycleClient {
  return {
    ...client,
    async listLifecycleAttempts({ changeId, after }, target) {
      const { items } = await client.listLifecycleAttempts({ changeId }, target)
      const at = after ? items.findIndex(({ id }) => id === after) + 1 : 0
      return {
        items: items.slice(at, at + 1),
        nextCursor: at + 1 < items.length ? items[at]!.id : null,
      }
    },
  }
}

const requirement = (id: string, stageRecordId: string) => ({
  id,
  stageRecordId,
  stepOrdinal: 0,
  stepSlug: 'first',
  floor: 'proof',
  reason: 'required',
  requirePullRequest: false,
  expectedExitCode: 0,
  expectedStatus: 'done',
  floorDeferrable: true,
  sessionId: session,
  createdAt: stamp(1),
  operatorRuling: false,
  satisfiedAt: null,
  satisfiedStepOrdinal: null,
  satisfiedStepSlug: null,
  satisfiedEvidence: null,
  abandonedAt: null,
  abandonedReason: null,
})

const review = {
  state: 'running' as const,
  activeSlug: 'review',
  activeOrdinal: 2,
  closedStepNotes: [note(1, 'first', 1)],
  updatedAt: stamp(1),
}

function refusedBeforeWriting(flow: Setup['flow'], first: FlowCursorRow) {
  for (const [row, values, reason] of [
    [
      first,
      { ...review, sessionId: cursorOwnerAfter('compose', null, 'other-session') },
      'session',
    ],
    [{ ...first, revision: first.revision + 1 }, review, 'lifecycle step'],
  ] as const)
    expect(() =>
      flow.write(row, {
        intent: 'advance',
        payload: {
          requestId: newRecordId(),
          stage: { id: first.record_id, expectedRevision: first.revision, values },
        },
      }),
    ).toThrow(reason)
}

async function childrenFollowTheStep(client: RecordLifecycleClient, { flow, id }: Setup) {
  const [met, dropped, textId] = [newRecordId(), newRecordId(), newRecordId()]
  const obligations = async () =>
    (await client.listLifecycleObligations({ changeId: id }, destination)).items
  const texts = async () =>
    (await client.listLifecycleStepTexts({ changeId: id }, destination)).items
  const first = (await flow.read(id))!
  refusedBeforeWriting(flow, first)
  await flow.write(first, {
    intent: 'advance',
    payload: {
      ...payload('advance', first, review),
      obligationInserts: [requirement(met, id), requirement(dropped, id)],
    },
    texts: [{ id: textId, stepOrdinal: 2, stepSlug: 'review', body: 'kept', createdAt: stamp(1) }],
  })
  const second = (await flow.read(id))!
  expect((await obligations()).map((row) => row.stageAttemptId)).toEqual([
    second.attempt_id!,
    second.attempt_id!,
  ])
  expect(await texts()).toMatchObject([
    { id: textId, body: 'kept', stageAttemptId: second.attempt_id },
  ])
  const closedStepNotes = [...review.closedStepNotes, note(3, 'review', 2)]
  await flow.write(second, {
    intent: 'advance',
    payload: {
      ...payload('advance', second, {
        ...review,
        activeSlug: 'last',
        activeOrdinal: 3,
        closedStepNotes,
        updatedAt: stamp(2),
      }),
      obligationUpdates: [
        {
          id: met,
          stageRecordId: id,
          satisfiedAt: stamp(2),
          satisfiedStepOrdinal: 2,
          satisfiedStepSlug: 'review',
          satisfiedEvidence: ['proof'],
        },
      ],
    },
  })
  const third = (await flow.read(id))!
  await flow.write(third, {
    intent: 'abandon',
    payload: {
      ...payload('abandon', third, {
        state: 'abandoned',
        closedStepNotes: [...closedStepNotes, note(4, 'last', 3)],
        updatedAt: stamp(3),
      }),
      obligationUpdates: [
        {
          id: dropped,
          stageRecordId: id,
          abandonedAt: stamp(3),
          abandonedReason: 'flow abandoned',
        },
      ],
      deleteTextIds: [textId],
    },
  })
  const settled = await obligations()
  expect(settled.find((row) => row.id === met)?.satisfiedStepSlug).toBe('review')
  expect(settled.find((row) => row.id === dropped)?.abandonedReason).toBe('flow abandoned')
  expect(await texts()).toEqual([])
  const ended = (await flow.read(id))!
  expect(JSON.parse(ended.closed)).toHaveLength(3)
  const paged = flowCursorStore(
    onePerPage(client),
    destination,
    { project, taskRecordId: null },
    () => definition,
  )
  expect(await paged.read(id)).toEqual(ended)
}

/** Moves the flow on to its last step between the reads that the first `times` tries make. */
function movedWhileRead(
  client: RecordLifecycleClient,
  times: number,
  move: () => Promise<unknown>,
) {
  let reads = 0
  return flowCursorStore(
    {
      ...client,
      async listLifecycleAttempts(input, target) {
        const page = await client.listLifecycleAttempts(input, target)
        if (reads++ < times) await move()
        return page
      },
    },
    destination,
    { project, taskRecordId: null },
    () => definition,
  )
}

async function readsOneMoment(client: RecordLifecycleClient, { flow, id }: Setup) {
  let branch = 0
  const rebind = async () => {
    const row = (await flow.read(id))!
    await flow.write(row, {
      intent: 'stage-update',
      payload: payload('stage-update', row, {
        arguments: { branch: `moved-${++branch}` },
        updatedAt: stamp(1),
      }),
    })
  }
  const settled = await movedWhileRead(client, 1, rebind).read(id)
  expect(settled).toEqual(await flow.read(id))
  expect(JSON.parse(settled!.args)).toEqual({ branch: 'moved-1' })
  await expect(movedWhileRead(client, 3, rebind).read(id)).rejects.toThrow('run the command again')
  await splitPagesAreReadAgain(client, { flow, id })
}

/** A step that closes between two pages shows as open beside its successor. */
async function splitPagesAreReadAgain(
  client: RecordLifecycleClient,
  { flow, id }: Pick<Setup, 'flow' | 'id'>,
) {
  const before = (await flow.read(id))!
  let split = true
  const reader = flowCursorStore(
    {
      ...client,
      async listLifecycleAttempts(input, target) {
        const old = await client.listLifecycleAttempts(input, target)
        if (!split) return old
        split = false
        await flow.write(before, {
          intent: 'advance',
          payload: payload('advance', before, {
            state: 'running',
            activeSlug: 'optional',
            activeOrdinal: 1,
            closedStepNotes: [note(1, 'first', 2)],
            updatedAt: stamp(2),
          }),
        })
        const { items } = await client.listLifecycleAttempts(input, target)
        const known = new Set(old.items.map((row) => row.id))
        return { ...old, items: [...old.items, ...items.filter((row) => !known.has(row.id))] }
      },
    },
    destination,
    { project, taskRecordId: null },
    () => definition,
  )
  expect((await reader.read(id))?.step_slug).toBe('optional')
}

async function onlyQuestionsProject(client: RecordLifecycleClient, { flow, id }: Setup) {
  const { attempt_id, position } = (await flow.read(id))!
  const attemptId = attempt_id!
  const holder = { session, epoch: position.change.epoch }
  for (const [name, waiting] of [
    ['approval', { question: 'Approve?' }],
    ['ruling', null],
    ['ruling', { question: 7 }],
  ] as const) {
    const wait = { attemptId, name, payload: waiting }
    await client.moveLifecycleFlow(id, { ...holder, wait }, destination)
    await expect(flow.read(id)).rejects.toThrow('is not a workflow question')
    const resume = { attemptId, outputs: [] }
    await client.moveLifecycleFlow(id, { ...holder, resume }, destination)
  }
}

async function unpinnedFlowHasNoRow(client: RecordLifecycleClient, projectId: string) {
  const { id, epoch } = await client.openLifecycleFlow({ projectId, session, machine }, destination)
  await client.assignLifecycleFlow(
    { id, session, epoch, taskKey: `DEV-UNPINNED-${id}`, kind: 'feature' },
    destination,
  )
  for (const [stage, step] of [
    ['plan', 'design'],
    ['review', 'triage'],
  ] as const)
    await client.writeLifecycleAttempt(
      id,
      { session, epoch, stage, step, attempt: 1, status: 'running' },
      destination,
    )
  const flow = flowCursorStore(client, destination, { project, taskRecordId: null }, () => {
    throw new Error('an unpinned flow has no definition')
  })
  expect(await flow.read(id)).toBeNull()
}

export function flowCursorContract(
  client: () => RecordLifecycleClient,
  projectId: () => string,
  seed: () => LifecycleFlowPin,
) {
  test('flow and cursor agree through skip, re-entry, ruling, arguments and finish', async () => {
    const stores = await setup(client(), projectId(), seed())
    try {
      const trail: unknown[] = []
      await advanceAndReturn(stores, trail)
      await parkAndAnswer(stores, trail)
      await refuseUnsupportedWrites(stores)
      await apply(stores, 'await-ruling', {
        state: 'awaiting-ruling',
        question: 'Finish anyway?',
        updatedAt: stamp(7),
      })
      trail.push(note(1, 'first', 8))
      await apply(stores, 'advance', {
        state: 'done',
        question: null,
        closedStepNotes: trail,
        updatedAt: stamp(8),
      })
    } finally {
      stores.database.close()
    }
  })

  test('a flow carries its obligations and texts through advance and abandon', async () => {
    const stores = await setup(client(), projectId(), seed())
    try {
      await childrenFollowTheStep(client(), stores)
    } finally {
      stores.database.close()
    }
  })

  test('a flow without a workflow has no row while engine steps are open', () =>
    unpinnedFlowHasNoRow(client(), projectId()))

  test('a flow is read at one moment and only with a workflow question', async () => {
    const stores = await setup(client(), projectId(), seed())
    try {
      await readsOneMoment(client(), stores)
      await onlyQuestionsProject(client(), stores)
    } finally {
      stores.database.close()
    }
  })

  test('flow and cursor abandon with the same terminal trail', async () => {
    const stores = await setup(client(), projectId(), seed())
    try {
      await apply(stores, 'abandon', {
        state: 'abandoned',
        closedStepNotes: [note(1, 'first', 1)],
        updatedAt: stamp(1),
      })
    } finally {
      stores.database.close()
    }
  })
}
