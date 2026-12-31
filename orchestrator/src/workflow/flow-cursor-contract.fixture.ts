import { expect, test } from 'bun:test'
import type { LifecycleFlowPin } from '../../../shared/lifecycle-contract.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { fixtureProjectRecordId, migratedTestDatabase } from '../database/test-database.fixture.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import type { FlowCursorRow } from './flow-cursor-row.ts'
import { flowCursorStore } from './flow-cursor-store.ts'
import { sqliteTaskFlowLocalStore, sqliteTaskFlowReadStore } from './task-flow-store-sqlite.ts'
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
    const cursor = sqliteTaskFlowLocalStore(database)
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
  trail.push(rebound('two', 'three', 5))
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
