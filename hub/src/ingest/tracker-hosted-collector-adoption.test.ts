import { beforeEach, expect, test } from 'bun:test'
import type { TrackerTask } from '../../../shared/trackers.ts'
import { declareFixtureProjectSpace } from '../../test/fixture-project-space.ts'
import { resetFixtureStore } from '../../test/run-fixtures.ts'
import {
  type FakeTrackerRecord as FakeRecord,
  fakeTrackerRecordFetch as fakeRecordFetch,
  hostedTrackerReadTask as hostedReadTask,
} from '../../test/tracker-fake-record.ts'
import { db, writeTransaction } from '../db.ts'
import type { PushedTask } from '../push-contract.ts'
import { hostedTaskFromTaskRow } from '../task-hosted-row.ts'
import { applyHostedCollectorPass } from './tracker-hosted-collector.ts'
import { planAdoptionRefusal } from './tracker-plan-adoption.ts'
import { trackerTaskRowPlan } from './tracker-row-plan.ts'
import { applyTrackerPlanOn, applyTrackerPlansOn, planTrackerTaskOn } from './trackers.ts'

declareFixtureProjectSpace('fixture', 'fixture-space')

const at = '2026-11-22T12:00:00.000Z'
const tasks: TrackerTask[] = ['FIX-1', 'FIX-2'].map((key) => ({
  externalId: key,
  key,
  project: 'fixture',
  title: key,
  status: 'open',
  category: 'open',
  updatedAt: at,
  assignee: null,
}))

beforeEach(resetFixtureStore)

async function collectMismatchedRow(input: {
  task?: TrackerTask
  storedTask?: TrackerTask
  hostedKey?: string
  hosted?: PushedTask
  sibling?: TrackerTask
  childFirst?: boolean
  unsentAt?: 'preflight' | 'apply'
}) {
  const task = input.task ?? { ...tasks[0]!, title: 'collected' }
  const storedTask = input.storedTask ?? task
  const localId = '01990000-0000-7000-8000-000000002590'
  const initial = trackerTaskRowPlan({
    task: { ...storedTask, title: 'local', status: 'open', category: 'open' },
    stored: null,
    effectiveKey: storedTask.key,
    parentRecordId: null,
    at,
    projectRecordId: '01990000-0000-7000-8000-000000002583',
  })
  initial.row.record_id = localId
  writeTransaction((conn) => {
    applyTrackerPlanOn(conn, initial)
    conn
      .query(
        `INSERT INTO task_comment(record_id,task_key,task_record_id,body,created_at)
         VALUES (?,?,?,?,?)`,
      )
      .run('01990000-0000-7000-8000-000000002591', storedTask.key, localId, 'child', at)
  })
  const keepUnsentEdit = (conn: ReturnType<typeof db>) =>
    conn
      .query(
        "INSERT INTO hosted_outbox(id,table_name,row_id,operation,queued_at) VALUES (?,'hub_task',?,'upsert',?)",
      )
      .run(Bun.randomUUIDv7(), localId, at)
  if (input.unsentAt === 'preflight') writeTransaction(keepUnsentEdit)
  const hostedId = '01990000-0000-7000-8000-000000002592'
  const hosted =
    input.hosted ??
    ({
      ...hostedTaskFromTaskRow(initial.row, hostedId),
      id: hostedId,
      ...(input.hostedKey ? { key: input.hostedKey } : {}),
      body: 'hosted body',
      source: 'mcp',
      revision: 2,
    } as PushedTask)
  const record: FakeRecord = {
    rows: new Map([[hostedId, hosted]]),
    reads: [],
    requests: [],
    readTask: hostedReadTask,
  }
  const result = await applyHostedCollectorPass({
    source: {
      project: 'fixture',
      supportsUpdatedSince: false,
      fetch: async () => ({ tasks: [], deletedKeys: [], complete: true }),
    },
    tasks: input.sibling
      ? input.childFirst
        ? [input.sibling, task]
        : [task, input.sibling]
      : [task],
    deletedKeys: [],
    backfillTasks: [],
    prefixes: [],
    at: '2026-11-22T13:00:00.000Z',
    options: {
      baseUrl: 'https://hub.example.test',
      token: 'test',
      fetch: fakeRecordFetch(record),
    },
    ports: {
      conn: db(),
      planTask: (candidate) => planTrackerTaskOn(db(), candidate, '2026-11-22T13:00:00.000Z'),
      applyPlans: (plans, reject) =>
        writeTransaction((conn) => {
          if (input.unsentAt === 'apply') keepUnsentEdit(conn)
          applyTrackerPlansOn(conn, plans, reject)
        }),
      adoptionRefusal: planAdoptionRefusal,
      inScope: () => true,
      prefix: (key) => key.split('-')[0]!,
    },
  })
  return { result, record, localId, hostedId }
}

test.each(['preflight', 'apply'] as const)(
  'tracker adoption reports the unsent edit found during %s and applies its sibling',
  async (unsentAt) => {
    const sibling = { ...tasks[1]!, title: 'sibling' }
    const { result, localId, hostedId } = await collectMismatchedRow({ sibling, unsentAt })
    expect(result.rejected).toEqual([
      expect.objectContaining({ reason: expect.stringContaining('unsent edits') }),
    ])
    expect(result.observations.map(({ task }) => task.key)).toEqual([sibling.key])
    expect(db().query('SELECT title FROM task WHERE record_id=?').get(localId)).toEqual({
      title: 'local',
    })
    expect(db().query('SELECT 1 FROM task WHERE record_id=?').get(hostedId)).toBeNull()
  },
)

test('an absent local id adopts the hosted key id and lands its sibling as guarded changes', async () => {
  const sibling = { ...tasks[1]!, title: 'sibling' }
  const { result, record, localId, hostedId } = await collectMismatchedRow({ sibling })

  expect(result.rejected).toEqual([])
  expect(record.reads).toEqual([tasks[0]!.key])
  expect(record.requests).toHaveLength(2)
  expect(record.requests[1]![0]).toMatchObject({
    id: hostedId,
    fields: ['title'],
    from: { title: 'local' },
  })
  expect(record.rows.get(hostedId)).toMatchObject({ title: 'collected', body: 'hosted body' })
  expect(record.rows.get(record.requests[0]![1]!.id)?.title).toBe('sibling')
  expect(
    db()
      .query<{ record_id: string }, [string]>('SELECT record_id FROM task WHERE key=?')
      .get('FIX-1'),
  ).toEqual({ record_id: hostedId })
  expect(
    db()
      .query<{ task_record_id: string }, [string]>(
        'SELECT task_record_id FROM task_comment WHERE task_key=?',
      )
      .get('FIX-1'),
  ).toEqual({ task_record_id: hostedId })
  expect(db().query('SELECT 1 FROM task WHERE record_id=?').get(localId)).toBeNull()
})

test('adopting a hosted id while renaming rekeys the stored row and its comment', async () => {
  const original = { ...tasks[0]!, key: 'FIX-OLD', title: 'local' }
  const renamed = { ...original, key: 'FIX-NEW', title: 'collected' }
  const { result, localId, hostedId } = await collectMismatchedRow({
    task: renamed,
    storedTask: original,
  })

  expect(result.rejected).toEqual([])
  expect(
    db().query<{ record_id: string; key: string }, []>('SELECT record_id,key FROM task').all(),
  ).toEqual([{ record_id: hostedId, key: 'FIX-NEW' }])
  expect(
    db().query<{ task_record_id: string }, []>('SELECT task_record_id FROM task_comment').get(),
  ).toEqual({ task_record_id: hostedId })
  expect(db().query('SELECT 1 FROM task WHERE record_id=?').get(localId)).toBeNull()
})

test('a rename already held under the hosted id retries as a guarded patch', async () => {
  const original = { ...tasks[0]!, key: 'FIX-OLD', title: 'local' }
  const renamed = { ...original, key: 'FIX-NEW', title: 'collected' }
  const { result, record, hostedId } = await collectMismatchedRow({
    task: renamed,
    storedTask: original,
    hostedKey: renamed.key,
  })

  expect(result.rejected).toEqual([])
  expect(record.requests.at(-1)?.[0]).toMatchObject({
    id: hostedId,
    fields: ['title'],
    from: { title: 'local' },
  })
  expect(record.rows.get(hostedId)).toMatchObject({
    key: renamed.key,
    title: 'collected',
    body: 'hosted body',
  })
})

test('a status change sends its event under the adopted hosted task id', async () => {
  const { record, hostedId } = await collectMismatchedRow({
    task: { ...tasks[0]!, title: 'collected', status: 'active', category: 'active' },
  })

  expect(record.requests).toHaveLength(3)
  expect(record.requests[2]![0]).toMatchObject({
    table: 'hub_task_status_event',
    row: { task_id: hostedId },
  })
  expect(
    db()
      .query<{ task_record_id: string }, []>('SELECT task_record_id FROM task_status_event')
      .get(),
  ).toEqual({ task_record_id: hostedId })
})

test('a child plan follows the parent id adopted in the same collection pass', async () => {
  const sibling = { ...tasks[1]!, title: 'child', parentKey: tasks[0]!.key }
  const { hostedId } = await collectMismatchedRow({ sibling, childFirst: true })

  expect(db().query('SELECT parent_record_id FROM task WHERE key=?').get(sibling.key)).toEqual({
    parent_record_id: hostedId,
  })
})
