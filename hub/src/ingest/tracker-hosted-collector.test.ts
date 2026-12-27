import { beforeEach, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { TrackerTask } from '../../../shared/trackers.ts'
import { declareFixtureProjectSpace } from '../../test/fixture-project-space.ts'
import { resetFixtureStore } from '../../test/run-fixtures.ts'
import { db, writeTransaction } from '../db.ts'
import { DELETED_ON_HOSTED_RECORD_REASON } from '../hosted-delete.ts'
import {
  fieldConflict,
  preconditionRequired,
  preconditionRequiredBody,
  revisionConflict,
  revisionConflictBody,
} from '../hosted-push-conflict.ts'
import { decidePushGuards, decideTaskUpsert } from '../hosted-push-decision.ts'
import { type HostedPushChange, type PushedTask, parseHostedPushItem } from '../push-contract.ts'
import { hostedTaskFromTaskRow } from '../task-hosted-row.ts'
import { applyHostedCollectorPass, sendTrackerPlans } from './tracker-hosted-collector.ts'
import { type TrackerTaskRowPlan, trackerTaskRowPlan } from './tracker-row-plan.ts'
import { applyTrackerPlanOn, observeTrackerTask, planTrackerTaskOn } from './trackers.ts'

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

test('a rejected planned row stays local-unapplied while an accepted sibling applies', async () => {
  const applied: string[] = []
  const result = await applyHostedCollectorPass({
    source: {
      project: 'fixture',
      supportsUpdatedSince: false,
      fetch: async () => ({ tasks: [], deletedKeys: [], complete: true }),
    },
    tasks,
    deletedKeys: [],
    backfillTasks: [],
    prefixes: [],
    at,
    options: {
      baseUrl: 'https://hub.example.test',
      token: 'test',
      fetch: async (_input, init) => {
        const changes = JSON.parse(String(init?.body)) as Array<{ id: string }>
        return Response.json(
          changes.map(({ id }, index) =>
            index === 0
              ? { id, status: 'rejected', reason: 'fixture conflict' }
              : { id, status: 'applied' },
          ),
        )
      },
    },
    ports: {
      conn: db(),
      planTask: (task) =>
        trackerTaskRowPlan({
          task,
          stored: null,
          effectiveKey: task.key,
          parentRecordId: null,
          at,
          projectRecordId: '01990000-0000-7000-8000-000000002583',
        }),
      applyPlans: (plans) => applied.push(...plans.map((plan) => plan.row.key)),
      inScope: () => true,
      prefix: (key) => key.split('-')[0]!,
    },
  })

  expect(applied).toEqual(['FIX-2'])
  expect(result.rejected).toHaveLength(1)
  expect(result.rejected[0]?.reason).toContain('fixture conflict')
})

test('an unchanged plan sends no request (mutation: dropping the change filter fails)', async () => {
  const inserted = trackerTaskRowPlan({
    task: tasks[0]!,
    stored: null,
    effectiveKey: tasks[0]!.key,
    parentRecordId: null,
    at,
    projectRecordId: '01990000-0000-7000-8000-000000002583',
  }).row
  let requests = 0
  await applyHostedCollectorPass({
    source: {
      project: 'fixture',
      supportsUpdatedSince: false,
      fetch: async () => ({ tasks: [], deletedKeys: [], complete: true }),
    },
    tasks: [tasks[0]!],
    deletedKeys: [],
    backfillTasks: [],
    prefixes: [],
    at,
    options: {
      baseUrl: 'https://hub.example.test',
      token: 'test',
      fetch: async () => {
        requests++
        return Response.json([])
      },
    },
    ports: {
      conn: db(),
      planTask: (task) =>
        trackerTaskRowPlan({
          task,
          stored: inserted,
          effectiveKey: task.key,
          parentRecordId: null,
          at,
          projectRecordId: '01990000-0000-7000-8000-000000002583',
        }),
      applyPlans: () => {},
      inScope: () => true,
      prefix: (key) => key.split('-')[0]!,
    },
  })
  expect(requests).toBe(0)
})

test('an event rejection applies neither row and the next pass resends both stages', async () => {
  const stored = trackerTaskRowPlan({
    task: tasks[0]!,
    stored: null,
    effectiveKey: tasks[0]!.key,
    parentRecordId: null,
    at,
    projectRecordId: '01990000-0000-7000-8000-000000002583',
  }).row
  const requests: string[][] = []
  let rejectEvent = true
  const applied: TrackerTaskRowPlan[] = []
  const run = () =>
    applyHostedCollectorPass({
      source: {
        project: 'fixture',
        supportsUpdatedSince: false,
        fetch: async () => ({ tasks: [], deletedKeys: [], complete: true }),
      },
      tasks: [{ ...tasks[0]!, status: 'active', category: 'active' }],
      deletedKeys: [],
      backfillTasks: [],
      prefixes: [],
      at,
      options: {
        baseUrl: 'https://hub.example.test',
        token: 'test',
        fetch: async (_input, init) => {
          const changes = JSON.parse(String(init?.body)) as Array<{ id: string; table: string }>
          requests.push(changes.map(({ table }) => table))
          return Response.json(
            changes.map(({ id, table }) =>
              rejectEvent && table === 'hub_task_status_event'
                ? { id, status: 'rejected', reason: 'fixture event refusal' }
                : { id, status: 'applied' },
            ),
          )
        },
      },
      ports: {
        conn: db(),
        planTask: (task) =>
          trackerTaskRowPlan({
            task,
            stored,
            effectiveKey: task.key,
            parentRecordId: null,
            at,
            projectRecordId: '01990000-0000-7000-8000-000000002583',
          }),
        applyPlans: (plans) => applied.push(...plans),
        inScope: () => true,
        prefix: (key) => key.split('-')[0]!,
      },
    })

  const refused = await run()
  expect(refused.rejected).toHaveLength(1)
  expect(applied).toHaveLength(0)
  rejectEvent = false
  await run()
  expect(applied).toHaveLength(1)
  expect(requests).toEqual([
    ['hub_task'],
    ['hub_task_status_event'],
    ['hub_task'],
    ['hub_task_status_event'],
  ])
})

test('sendTrackerPlans refuses a batch spanning two projects', async () => {
  const first = trackerTaskRowPlan({
    task: tasks[0]!,
    stored: null,
    effectiveKey: tasks[0]!.key,
    parentRecordId: null,
    at,
    projectRecordId: '01990000-0000-7000-8000-000000002583',
  })
  const second = trackerTaskRowPlan({
    task: { ...tasks[1]!, project: 'other' },
    stored: null,
    effectiveKey: tasks[1]!.key,
    parentRecordId: null,
    at,
    projectRecordId: '01990000-0000-7000-8000-000000002584',
  })
  await expect(sendTrackerPlans([first, second])).rejects.toThrow(
    'tracker plan batch spans more than one project: fixture and other',
  )
})

function changedTitlePlan(key: string, before: string, after: string): TrackerTaskRowPlan {
  const task = { ...tasks[0]!, externalId: key, key, title: before }
  const stored = trackerTaskRowPlan({
    task,
    stored: null,
    effectiveKey: key,
    parentRecordId: null,
    at,
    projectRecordId: '01990000-0000-7000-8000-000000002583',
  }).row
  return trackerTaskRowPlan({
    task: { ...task, title: after },
    stored,
    effectiveKey: key,
    parentRecordId: null,
    at: '2026-11-22T13:00:00.000Z',
    projectRecordId: '01990000-0000-7000-8000-000000002583',
  })
}

function newTaskPlan(key = 'FIX-1', title = 'collected'): TrackerTaskRowPlan {
  return trackerTaskRowPlan({
    task: { ...tasks[0]!, externalId: key, key, title },
    stored: null,
    effectiveKey: key,
    parentRecordId: null,
    at,
    projectRecordId: '01990000-0000-7000-8000-000000002583',
  })
}

type FakeRecord = {
  rows: Map<string, PushedTask>
  reads: string[]
  requests: HostedPushChange[][]
  missingOnRead?: Set<string>
  readTask?: (task: PushedTask) => PushedTask
  beforeGuard?: (request: number, rows: Map<string, PushedTask>) => void
  outcomes?: (changes: HostedPushChange[]) => Array<{
    id: string
    status: 'applied' | 'duplicate' | 'rejected'
    adoptedId?: string
    reason?: string
  }>
}

function hostedReadTask(task: PushedTask): PushedTask {
  const { projectId, ...hosted } = task
  return {
    ...hosted,
    project_id: projectId,
    space_id: '01990000-0000-7000-8000-000000000001',
    revision: 2,
    created_at: '2026-11-20T10:00:00.000Z',
    first_seen: '2026-11-20T10:00:00.000Z',
    last_seen: '2026-11-22T14:00:00.000Z',
    updated_at: '2026-11-22T12:00:00Z',
  } as PushedTask
}

function guardConflict(
  change: HostedPushChange,
  current: PushedTask | undefined,
  index: number,
): Response | null {
  const parsed = parseHostedPushItem(change)
  if ('outcome' in parsed) throw new Error(parsed.outcome.reason)
  const decision = decidePushGuards(parsed.input, current)
  if (decision.kind === 'ok') return null
  if (decision.kind === 'precondition-required') {
    const error = preconditionRequired({
      table: parsed.input.table,
      id: parsed.input.id,
      key: decision.key,
      appliedIndex: index,
    })
    return Response.json(preconditionRequiredBody(error, index), { status: error.status })
  }
  const error =
    decision.kind === 'field-conflict'
      ? fieldConflict({
          table: parsed.input.table,
          id: parsed.input.id,
          key: decision.key,
          field: decision.field,
          currentValue: decision.currentValue,
          currentRevision: decision.currentRevision,
          appliedIndex: index,
        })
      : revisionConflict({
          table: parsed.input.table,
          id: parsed.input.id,
          key: decision.key,
          expected: decision.expected,
          current: decision.current,
          appliedIndex: index,
        })
  return Response.json(revisionConflictBody(error, index), { status: error.status })
}

function fakeRecordFetch(record: FakeRecord) {
  return async (input: string, init?: RequestInit) => {
    const url = new URL(input)
    if (init?.method === 'GET') return fakeRecordRead(record, url)
    const changes = JSON.parse(String(init?.body)) as HostedPushChange[]
    record.requests.push(changes)
    record.beforeGuard?.(record.requests.length, record.rows)
    return fakeRecordWrite(record, changes)
  }
}

function fakeRecordRead(record: FakeRecord, url: URL): Response {
  const id = decodeURIComponent(url.pathname.split('/').at(-1)!)
  record.reads.push(id)
  if (record.missingOnRead?.has(id))
    return Response.json({ error: 'task not found' }, { status: 404 })
  const task = record.rows.get(id) ?? [...record.rows.values()].find((row) => row.key === id)
  if (!task) return Response.json({ error: 'task not found' }, { status: 404 })
  return Response.json({
    task: task && record.readTask ? record.readTask(task) : task,
    comments: [],
    documents: [],
  })
}

function applyFakeRecordChange(next: Map<string, PushedTask>, change: HostedPushChange) {
  if (change.table !== 'hub_task' || change.op !== 'upsert')
    return { id: change.id, status: 'applied' as const }
  const decision = decideTaskUpsert(next.get(change.id) ?? null, change.row, change.fields ?? null)
  if (decision.kind === 'reject')
    return { id: change.id, status: 'rejected' as const, reason: decision.reason }
  if (decision.kind === 'insert' || decision.kind === 'replace') next.set(change.id, decision.row)
  if (decision.kind === 'patch')
    next.set(change.id, { ...next.get(change.id)!, ...decision.values })
  return { id: change.id, status: 'applied' as const }
}

function fakeRecordWrite(record: FakeRecord, changes: HostedPushChange[]): Response {
  for (const [index, change] of changes.entries()) {
    const conflict = guardConflict(change, record.rows.get(change.id), index)
    if (conflict) return conflict
  }
  const next = new Map(record.rows)
  const outcomes = changes.map((change) => applyFakeRecordChange(next, change))
  record.rows = next
  return Response.json(record.outcomes?.(changes) ?? outcomes)
}

test('collector sends content fields and stored values without reading a fresh batch', async () => {
  const plan = changedTitlePlan('FIX-1', 'before', 'after')
  const record: FakeRecord = {
    rows: new Map([[plan.row.record_id, hostedTaskFromTaskRow(plan.stored!, plan.row.record_id)]]),
    reads: [],
    requests: [],
  }

  await sendTrackerPlans([plan], {
    baseUrl: 'https://hub.example.test',
    token: 'test',
    fetch: fakeRecordFetch(record),
  })

  expect(record.requests[0]![0]).toMatchObject({
    fields: ['title'],
    from: { title: 'before' },
  })
  expect(record.requests[0]![0]).not.toHaveProperty('expected_revision')
  expect(record.reads).toEqual([])
})

test('a new-task insert that already exists is re-read and lands as a guarded patch', async () => {
  const plan = newTaskPlan()
  const incoming = hostedTaskFromTaskRow(plan.row, plan.row.record_id)
  const record: FakeRecord = {
    rows: new Map([[plan.row.record_id, { ...incoming, title: 'hosted', revision: 2 }]]),
    reads: [],
    requests: [],
    readTask: hostedReadTask,
  }

  await sendTrackerPlans([plan], {
    baseUrl: 'https://hub.example.test',
    token: 'test',
    fetch: fakeRecordFetch(record),
  })

  expect(record.reads).toEqual([plan.row.record_id])
  expect(record.requests).toHaveLength(2)
  expect(record.requests[0]![0]).toMatchObject({ expected_revision: 0 })
  expect(record.requests[1]![0]).toMatchObject({
    fields: ['title'],
    from: { title: 'hosted' },
  })
  expect(record.requests[1]![0]).not.toHaveProperty('expected_revision')
  expect(record.rows.get(plan.row.record_id)?.title).toBe('collected')
})

test('a key rename on an insert retry keeps the whole-row exemption', async () => {
  const plan = newTaskPlan('FIX-RENAMED')
  const incoming = hostedTaskFromTaskRow(plan.row, plan.row.record_id)
  const record: FakeRecord = {
    rows: new Map([[plan.row.record_id, { ...incoming, key: 'FIX-1', revision: 2 }]]),
    reads: [],
    requests: [],
    readTask: hostedReadTask,
  }

  await sendTrackerPlans([plan], {
    baseUrl: 'https://hub.example.test',
    token: 'test',
    fetch: fakeRecordFetch(record),
  })

  expect(record.requests).toHaveLength(2)
  expect(record.requests[1]![0]).toMatchObject({ row: { key: 'FIX-RENAMED' } })
  expect(record.requests[1]![0]).not.toHaveProperty('fields')
  expect(record.requests[1]![0]).not.toHaveProperty('from')
  expect(record.requests[1]![0]).not.toHaveProperty('expected_revision')
})

test('a new-task insert that already matches retries as insert-if-absent', async () => {
  const plan = newTaskPlan()
  const incoming = hostedTaskFromTaskRow(plan.row, plan.row.record_id)
  const record: FakeRecord = {
    rows: new Map([[plan.row.record_id, { ...incoming, revision: 2 }]]),
    reads: [],
    requests: [],
    readTask: hostedReadTask,
  }

  await sendTrackerPlans([plan], {
    baseUrl: 'https://hub.example.test',
    token: 'test',
    fetch: fakeRecordFetch(record),
  })

  expect(record.requests[1]![0]).toMatchObject({ fields: [], from: {} })
  expect(record.requests[1]![0]).not.toHaveProperty('expected_revision')
})

test('a conflicting new-task insert missing on re-read gets the deleted-row rejection', async () => {
  const deleted = newTaskPlan('FIX-1', 'collected one')
  const sibling = newTaskPlan('FIX-2', 'collected two')
  const deletedIncoming = {
    ...hostedTaskFromTaskRow(deleted.row, deleted.row.record_id),
    title: 'hosted deleted',
  }
  const record: FakeRecord = {
    rows: new Map([[deleted.row.record_id, { ...deletedIncoming, deleted_at: at, revision: 2 }]]),
    reads: [],
    requests: [],
    missingOnRead: new Set([deleted.row.record_id]),
  }

  const result = await sendTrackerPlans([deleted, sibling], {
    baseUrl: 'https://hub.example.test',
    token: 'test',
    fetch: fakeRecordFetch(record),
  })

  expect(record.reads).toEqual([deleted.row.record_id])
  expect(record.requests).toHaveLength(2)
  expect(result.accepted.map((plan) => plan.row.key)).toEqual(['FIX-2'])
  expect(result.rejected).toEqual([
    { id: deleted.row.record_id, reason: DELETED_ON_HOSTED_RECORD_REASON },
  ])
  expect(record.rows.get(deleted.row.record_id)).toMatchObject({
    deleted_at: at,
    title: 'hosted deleted',
  })
  expect(record.rows.get(sibling.row.record_id)?.title).toBe('collected two')
})

test('a second conflict for a new-task insert stops with its identity and remedy', async () => {
  const plan = newTaskPlan()
  const incoming = hostedTaskFromTaskRow(plan.row, plan.row.record_id)
  const record: FakeRecord = {
    rows: new Map([[plan.row.record_id, { ...incoming, title: 'hosted one', revision: 2 }]]),
    reads: [],
    requests: [],
    readTask: hostedReadTask,
    beforeGuard: (request, rows) => {
      if (request === 2)
        rows.set(plan.row.record_id, { ...rows.get(plan.row.record_id)!, title: 'hosted two' })
    },
  }

  await expect(
    sendTrackerPlans([plan], {
      baseUrl: 'https://hub.example.test',
      token: 'test',
      fetch: fakeRecordFetch(record),
    }),
  ).rejects.toThrow(
    `task FIX-1 (${plan.row.record_id}) changed on the hosted record while it was being collected; refresh with \`${PLATFORM_SLUG} task show FIX-1\` and retry`,
  )
  expect(record.reads).toEqual([plan.row.record_id])
})

test('two stale collector rows are each re-read once and both land', async () => {
  const plans = [
    changedTitlePlan('FIX-1', 'local one', 'collected one'),
    changedTitlePlan('FIX-2', 'local two', 'collected two'),
  ]
  const rows = new Map(
    plans.map((plan, index) => {
      const row = hostedTaskFromTaskRow(plan.stored!, plan.row.record_id)
      return [plan.row.record_id, { ...row, title: `hosted ${index + 1}`, revision: 2 }] as const
    }),
  )
  const record: FakeRecord = { rows, reads: [], requests: [] }

  await sendTrackerPlans(plans, {
    baseUrl: 'https://hub.example.test',
    token: 'test',
    fetch: fakeRecordFetch(record),
  })

  expect(record.reads).toEqual(plans.map((plan) => plan.row.record_id))
  expect(record.requests).toHaveLength(3)
  expect(plans.map((plan) => record.rows.get(plan.row.record_id)?.title)).toEqual([
    'collected one',
    'collected two',
  ])
})

test('a conflicting row missing on re-read falls back to the deleted-row rejection', async () => {
  const deleted = changedTitlePlan('FIX-1', 'local one', 'collected one')
  const sibling = changedTitlePlan('FIX-2', 'local two', 'collected two')
  const deletedHosted = hostedTaskFromTaskRow(deleted.stored!, deleted.row.record_id)
  const siblingHosted = hostedTaskFromTaskRow(sibling.stored!, sibling.row.record_id)
  const record: FakeRecord = {
    rows: new Map([
      [
        deleted.row.record_id,
        { ...deletedHosted, title: 'hosted deleted', deleted_at: at, revision: 2 },
      ],
      [sibling.row.record_id, siblingHosted],
    ]),
    reads: [],
    requests: [],
    missingOnRead: new Set([deleted.row.record_id]),
  }

  const result = await sendTrackerPlans([deleted, sibling], {
    baseUrl: 'https://hub.example.test',
    token: 'test',
    fetch: fakeRecordFetch(record),
  })

  expect(record.reads).toEqual([deleted.row.record_id])
  expect(record.requests).toHaveLength(2)
  expect(result.accepted.map((plan) => plan.row.key)).toEqual(['FIX-2'])
  expect(result.rejected).toEqual([
    { id: deleted.row.record_id, reason: DELETED_ON_HOSTED_RECORD_REASON },
  ])
  expect(record.rows.get(sibling.row.record_id)?.title).toBe('collected two')
})

test('a second conflict for one collector row stops with its identity and remedy', async () => {
  const plan = changedTitlePlan('FIX-1', 'local', 'collected')
  const hosted = hostedTaskFromTaskRow(plan.stored!, plan.row.record_id)
  const record: FakeRecord = {
    rows: new Map([[plan.row.record_id, { ...hosted, title: 'hosted one', revision: 2 }]]),
    reads: [],
    requests: [],
    beforeGuard: (request, rows) => {
      if (request === 2)
        rows.set(plan.row.record_id, { ...rows.get(plan.row.record_id)!, title: 'hosted two' })
    },
  }

  await expect(
    sendTrackerPlans([plan], {
      baseUrl: 'https://hub.example.test',
      token: 'test',
      fetch: fakeRecordFetch(record),
    }),
  ).rejects.toThrow(
    `task FIX-1 (${plan.row.record_id}) changed on the hosted record while it was being collected; refresh with \`${PLATFORM_SLUG} task show FIX-1\` and retry`,
  )
  expect(record.reads).toEqual([plan.row.record_id])
})

async function collectMismatchedRow(input: {
  task?: TrackerTask
  storedTask?: TrackerTask
  hostedKey?: string
  hosted?: PushedTask
  sibling?: TrackerTask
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
    tasks: input.sibling ? [task, input.sibling] : [task],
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
      applyPlans: (plans) =>
        writeTransaction((conn) => {
          for (const plan of plans) applyTrackerPlanOn(conn, plan)
        }),
      adoptionCollision: (plan, id) => {
        const holder = db()
          .query<{ project: string; key: string }, [string]>(
            'SELECT project,key FROM task WHERE record_id=?',
          )
          .get(id)
        return holder && (holder.project !== plan.row.project || holder.key !== plan.row.key)
          ? holder
          : null
      },
      inScope: () => true,
      prefix: (key) => key.split('-')[0]!,
    },
  })
  return { result, record, localId, hostedId }
}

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
    db()
      .query<{ task_record_id: string }, []>('SELECT task_record_id FROM task_comment')
      .get(),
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

test('an absent id and key retries as an insert at revision zero under the planned id', async () => {
  const plan = changedTitlePlan('FIX-1', 'local', 'collected')
  const record: FakeRecord = { rows: new Map(), reads: [], requests: [] }

  await sendTrackerPlans([plan], {
    baseUrl: 'https://hub.example.test',
    token: 'test',
    fetch: fakeRecordFetch(record),
  })

  expect(record.reads).toEqual(['FIX-1'])
  expect(record.requests[1]![0]).toMatchObject({
    id: plan.row.record_id,
    expected_revision: 0,
  })
  expect(record.rows.get(plan.row.record_id)?.title).toBe('collected')
})

for (const mismatch of ['project', 'source'] as const) {
  test(`a hosted key with another ${mismatch} rejects only its row`, async () => {
    const task = { ...tasks[0]!, title: 'collected' }
    const localId = '01990000-0000-7000-8000-000000002590'
    const hostedId = '01990000-0000-7000-8000-000000002592'
    const seed = trackerTaskRowPlan({
      task: { ...task, title: 'local' },
      stored: null,
      effectiveKey: task.key,
      parentRecordId: null,
      at,
      projectRecordId: '01990000-0000-7000-8000-000000002583',
    })
    seed.row.record_id = localId
    writeTransaction((conn) => applyTrackerPlanOn(conn, seed))
    const hosted = {
      ...hostedTaskFromTaskRow(seed.row, hostedId),
      id: hostedId,
      revision: 2,
      ...(mismatch === 'project'
        ? { project: 'other', project_name: 'other' }
        : { source: 'local' as const }),
    }
    const record: FakeRecord = {
      rows: new Map([[hostedId, hosted]]),
      reads: [],
      requests: [],
      readTask: hostedReadTask,
    }
    const sibling = changedTitlePlan('FIX-2', 'sibling local', 'sibling collected')
    record.rows.set(
      sibling.row.record_id,
      hostedTaskFromTaskRow(sibling.stored!, sibling.row.record_id),
    )
    const before = db().query('SELECT * FROM task').all()

    const result = await sendTrackerPlans(
      [planTrackerTaskOn(db(), task, '2026-11-22T13:00:00.000Z'), sibling],
      {
        baseUrl: 'https://hub.example.test',
        token: 'test',
        fetch: fakeRecordFetch(record),
      },
      (plan, id) => {
        const holder = db()
          .query<{ project: string; key: string }, [string]>(
            'SELECT project,key FROM task WHERE record_id=?',
          )
          .get(id)
        return holder && (holder.project !== plan.row.project || holder.key !== plan.row.key)
          ? holder
          : null
      },
    )
    expect(result.rejected).toEqual([
      {
        id: localId,
        reason: expect.stringContaining(`local id ${localId} and hosted id ${hostedId}`),
      },
    ])
    expect(result.accepted).toEqual([sibling])
    expect(record.rows.get(sibling.row.record_id)?.title).toBe('sibling collected')
    expect(db().query('SELECT * FROM task').all()).toEqual(before)
  })
}

test('an adopted task outcome rebinds the plan before returning it', async () => {
  const plan = changedTitlePlan('FIX-1', 'before', 'after')
  plan.row.status = 'active'
  plan.row.status_category = 'active'
  plan.event = {
    record_id: '01990000-0000-7000-8000-000000002594',
    task_key: plan.row.key,
    task_record_id: plan.row.record_id,
    at,
    from_status: 'open',
    to_status: 'active',
    actor_user_id: null,
    actor_name: null,
    agent: null,
    run_id: null,
    project_name: plan.row.project,
    project_record_id: plan.row.project_record_id ?? null,
  }
  const adoptedId = '01990000-0000-7000-8000-000000002593'
  const record: FakeRecord = {
    rows: new Map([[plan.row.record_id, hostedTaskFromTaskRow(plan.stored!, plan.row.record_id)]]),
    reads: [],
    requests: [],
    outcomes: (changes) =>
      changes.map((change) => ({ id: change.id, status: 'applied', adoptedId })),
  }

  const result = await sendTrackerPlans([plan], {
    baseUrl: 'https://hub.example.test',
    token: 'test',
    fetch: fakeRecordFetch(record),
  })

  expect(result.accepted).toHaveLength(1)
  expect(plan.row.record_id).toBe(adoptedId)
  expect(plan.event?.task_record_id).toBe(adoptedId)
  expect(record.requests[1]![0]).toMatchObject({ row: { task_id: adoptedId } })
})

test('a hosted-id collision rejects only that adoption and lands its sibling', async () => {
  const adopted = changedTitlePlan('FIX-1', 'local one', 'collected one')
  const sibling = changedTitlePlan('FIX-2', 'local two', 'collected two')
  const hostedId = '01990000-0000-7000-8000-000000002595'
  const record: FakeRecord = {
    rows: new Map([
      [
        hostedId,
        {
          ...hostedTaskFromTaskRow(adopted.stored!, hostedId),
          id: hostedId,
          revision: 2,
        },
      ],
      [sibling.row.record_id, hostedTaskFromTaskRow(sibling.stored!, sibling.row.record_id)],
    ]),
    reads: [],
    requests: [],
    readTask: hostedReadTask,
  }

  const result = await sendTrackerPlans(
    [adopted, sibling],
    {
      baseUrl: 'https://hub.example.test',
      token: 'test',
      fetch: fakeRecordFetch(record),
    },
    (_plan, id) => (id === hostedId ? { project: 'other', key: 'OTHER-1' } : null),
  )

  expect(result.accepted.map((plan) => plan.row.key)).toEqual(['FIX-2'])
  expect(result.rejected[0]?.reason).toContain(`hosted id ${hostedId}`)
  expect(record.rows.get(sibling.row.record_id)?.title).toBe('collected two')
})

test('observeTrackerTask refuses a hosted-id collision without changing local state', async () => {
  const target = { ...tasks[0]!, title: 'local' }
  const localId = '01990000-0000-7000-8000-000000002596'
  const hostedId = '01990000-0000-7000-8000-000000002597'
  const targetSeed = trackerTaskRowPlan({
    task: target,
    stored: null,
    effectiveKey: target.key,
    parentRecordId: null,
    at,
    projectRecordId: '01990000-0000-7000-8000-000000002583',
  })
  targetSeed.row.record_id = localId
  const holderSeed = trackerTaskRowPlan({
    task: { ...tasks[1]!, title: 'holder' },
    stored: null,
    effectiveKey: tasks[1]!.key,
    parentRecordId: null,
    at,
    projectRecordId: '01990000-0000-7000-8000-000000002583',
  })
  holderSeed.row.record_id = hostedId
  writeTransaction((conn) => {
    applyTrackerPlanOn(conn, targetSeed)
    applyTrackerPlanOn(conn, holderSeed)
  })
  const record: FakeRecord = {
    rows: new Map([
      [
        hostedId,
        {
          ...hostedTaskFromTaskRow(targetSeed.row, hostedId),
          id: hostedId,
          source: 'mcp',
          revision: 2,
        } as PushedTask,
      ],
    ]),
    reads: [],
    requests: [],
    readTask: hostedReadTask,
  }
  const before = db().query('SELECT * FROM task ORDER BY key').all()

  await expect(
    observeTrackerTask({ ...target, title: 'collected' }, '2026-11-22T13:00:00.000Z', [], {
      baseUrl: 'https://hub.example.test',
      token: 'test',
      fetch: fakeRecordFetch(record),
    }),
  ).rejects.toThrow(`hosted id ${hostedId}`)
  expect(db().query('SELECT * FROM task ORDER BY key').all()).toEqual(before)
})

test('collector patch preserves a concurrent hosted field it did not touch', async () => {
  const plan = changedTitlePlan('FIX-1', 'before', 'after')
  const hosted = hostedTaskFromTaskRow(plan.stored!, plan.row.record_id)
  const record: FakeRecord = {
    rows: new Map([[plan.row.record_id, { ...hosted, body: 'hosted body', revision: 2 }]]),
    reads: [],
    requests: [],
  }

  await sendTrackerPlans([plan], {
    baseUrl: 'https://hub.example.test',
    token: 'test',
    fetch: fakeRecordFetch(record),
  })

  expect(record.rows.get(plan.row.record_id)).toMatchObject({ title: 'after', body: 'hosted body' })
  expect(record.reads).toEqual([])
})

test('a collector transport failure leaves local tracker state and outbox unchanged', async () => {
  const before = {
    tasks: db().query('SELECT * FROM task').all(),
    events: db().query('SELECT * FROM task_status_event').all(),
    outbox: db().query('SELECT * FROM hosted_outbox').all(),
  }
  await expect(
    applyHostedCollectorPass({
      source: {
        project: 'fixture',
        supportsUpdatedSince: false,
        fetch: async () => ({ tasks: [], deletedKeys: [], complete: true }),
      },
      tasks: [tasks[0]!],
      deletedKeys: [],
      backfillTasks: [],
      prefixes: [],
      at,
      options: {
        baseUrl: 'https://hub.example.test',
        token: 'test',
        fetch: async () => {
          throw new Error('fixture record unreachable; retry collection')
        },
      },
      ports: {
        conn: db(),
        planTask: (task) =>
          trackerTaskRowPlan({
            task,
            stored: null,
            effectiveKey: task.key,
            parentRecordId: null,
            at,
            projectRecordId: '01990000-0000-7000-8000-000000002583',
          }),
        applyPlans: () => {
          throw new Error('local apply ran before transport completed')
        },
        inScope: () => true,
        prefix: (key) => key.split('-')[0]!,
      },
    }),
  ).rejects.toThrow('fixture record unreachable; retry collection')
  expect(db().query('SELECT * FROM task').all()).toEqual(before.tasks)
  expect(db().query('SELECT * FROM task_status_event').all()).toEqual(before.events)
  expect(db().query('SELECT * FROM hosted_outbox').all()).toEqual(before.outbox)
})

test('one hosted pass sends and applies deletion, retirement, and backfill rows', async () => {
  writeTransaction((conn) => {
    const insert = conn.query(
      `INSERT INTO task
       (record_id,external_id,key,project,title,status,status_category,source,first_seen,last_seen,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    )
    insert.run(
      '01990000-0000-7000-8000-000000002501',
      'deleted-1',
      'FIX-DELETE',
      'fixture',
      'Delete me',
      'open',
      'open',
      'mcp',
      at,
      at,
      at,
    )
    insert.run(
      '01990000-0000-7000-8000-000000002502',
      'retired-1',
      'OLD-RETIRE',
      'fixture',
      'Retire me',
      'active',
      'active',
      'mcp',
      at,
      at,
      at,
    )
  })
  const received: Array<Array<{ table: string; row: Record<string, unknown> }>> = []
  const result = await applyHostedCollectorPass({
    source: {
      project: 'fixture',
      supportsUpdatedSince: false,
      fetch: async () => ({ tasks: [], deletedKeys: [], complete: true }),
    },
    tasks: [],
    deletedKeys: ['FIX-DELETE'],
    backfillTasks: [{ ...tasks[0]!, key: 'FIX-BACKFILL', externalId: 'backfill-1' }],
    prefixes: ['FIX'],
    at,
    options: {
      baseUrl: 'https://hub.example.test',
      token: 'test',
      fetch: async (_input, init) => {
        const changes = JSON.parse(String(init?.body)) as Array<{
          id: string
          table: string
          row: Record<string, unknown>
        }>
        received.push(changes)
        return Response.json(changes.map(({ id }) => ({ id, status: 'applied' })))
      },
    },
    ports: {
      conn: db(),
      planTask: (task) => planTrackerTaskOn(db(), task, at),
      applyPlans: (plans) =>
        writeTransaction((conn) => {
          for (const plan of plans) applyTrackerPlanOn(conn, plan)
        }),
      inScope: (key) => key.startsWith('FIX-'),
      prefix: (key) => key.split('-')[0]!,
    },
  })

  expect(result).toMatchObject({ retired: 1, deletions: { dropped: 1 }, backfill: { filled: 1 } })
  expect(received[0]!.map(({ row }) => [row.key, row.status_category])).toEqual([
    ['FIX-DELETE', 'dropped'],
    ['OLD-RETIRE', 'dropped'],
    ['FIX-BACKFILL', 'open'],
  ])
  expect(received[1]!.map(({ table }) => table)).toEqual(['hub_task_status_event'])
  expect(
    db()
      .query<{ key: string; status_category: string; retired_reason: string | null }, []>(
        `SELECT key,status_category,retired_reason FROM task ORDER BY key`,
      )
      .all(),
  ).toEqual([
    { key: 'FIX-BACKFILL', status_category: 'open', retired_reason: null },
    { key: 'FIX-DELETE', status_category: 'dropped', retired_reason: null },
    {
      key: 'OLD-RETIRE',
      status_category: 'dropped',
      retired_reason:
        "out of scope: key prefix OLD is not among fixture's declared key prefixes FIX",
    },
  ])
})
