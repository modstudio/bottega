import type { Database } from 'bun:sqlite'
import { expect, spyOn, test } from 'bun:test'
import { resolvedRecordOrigin } from '../../../shared/record-api-url.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import { taskFlowWriteTarget } from '../record/record-task-flow-write-target.ts'
import { taskFlowLocalWrite } from './task-flow-local-write.ts'
import { saveTaskFlow } from './task-flow-save.ts'
import { taskFlowLocalStore } from './task-flow-store.ts'
import { sqliteTaskFlowLocalStore } from './task-flow-store-sqlite.ts'
import type { TaskFlowIntentInput } from './task-flow-store-types.ts'
import { composeWorkflowWithCursor } from './workflow-cursor.ts'
import { args, context, database } from './workflow-cursor-test.fixture.ts'

const at = '2026-12-31T09:00:00.000Z'

async function localStage(database: Database) {
  const { cursor } = await composeWorkflowWithCursor(
    'flow',
    'fixture',
    'default',
    args,
    context,
    database,
    {},
    {},
  )
  return sqliteTaskFlowLocalStore(database).stageByHandle('fixture', cursor!.id)!
}

function update(id: string, revision: number): TaskFlowIntentInput<'stage-update'> {
  return {
    requestId: newRecordId(),
    stages: [{ id, expectedRevision: revision, values: { updatedAt: at } }],
  }
}

function options(database: Database, client?: RecordTaskFlowClient) {
  const target = taskFlowWriteTarget('fixture', database)
  target.destination = Promise.resolve({ destinationSpaceId: 'fixture-space' })
  return { target, client }
}

function bindHosted(database: Database) {
  database
    .query('INSERT INTO record_install_binding (id,bound_at,record_origin) VALUES (1,?,?)')
    .run(at, resolvedRecordOrigin())
}

test.each(['local', 'hosted'] as const)(
  'orders between, before, and after on a %s install',
  async (mode) => {
    using db = database()
    const stage = await localStage(db)
    const { record_id: id, revision } = stage
    const mirror = () => sqliteTaskFlowLocalStore(db).stageRevision(id)
    const hostedResult = { revisions: { [id]: revision + 2 } }
    const events: string[] = []
    const client: RecordTaskFlowClient = {
      updateTaskFlowStage: async () => {
        expect(db.inTransaction).toBeFalse()
        events.push('hosted')
        return hostedResult
      },
    }
    if (mode === 'hosted') bindHosted(db)
    const nextRevision = await saveTaskFlow('stage-update', update(id, revision), {
      ...options(db, client),
      between: async () => {
        expect(db.inTransaction).toBeFalse()
        await Promise.resolve()
        events.push('between')
      },
      before: (_store, hosted) => {
        expect(db.inTransaction).toBeTrue()
        expect(hosted).toEqual(mode === 'hosted' ? hostedResult : null)
        expect(mirror()).toBe(revision)
        events.push('before')
      },
      after: (_store, result, hosted) => {
        expect(db.inTransaction).toBeTrue()
        expect(hosted).toEqual(mode === 'hosted' ? hostedResult : null)
        expect(mirror()).toBe(mode === 'hosted' ? revision : revision + 1)
        events.push('after')
        return result.revisions[id]!
      },
    })
    expect(events).toEqual(
      mode === 'hosted' ? ['hosted', 'between', 'before', 'after'] : ['between', 'before', 'after'],
    )
    expect(nextRevision).toBe(revision + (mode === 'hosted' ? 2 : 1))
  },
)

test.each(['before', 'write', 'after'] as const)(
  'rolls back the batch when %s fails',
  async (point) => {
    using db = database()
    const { record_id: id, revision } = await localStage(db)
    const mark = () =>
      db.query('UPDATE workflow_cursor SET revision=revision+1 WHERE record_id=?').run(id)
    const payloads = [
      update(id, revision + 1),
      update(id, point === 'write' ? revision : revision + 2),
    ]
    let afterRan = false
    await expect(
      saveTaskFlow('stage-update', payloads, {
        ...options(db),
        before: () => {
          mark()
          if (point === 'before') throw new Error('before failed')
        },
        after: () => {
          afterRan = true
          if (point === 'after') throw new Error('after failed')
        },
      }),
    ).rejects.toThrow(point === 'write' ? 'rerun the command' : `${point} failed`)
    expect(afterRan).toBe(point === 'after')
    expect(sqliteTaskFlowLocalStore(db).stageRevision(id)).toBe(revision)
  },
)

test('returns batch results after one local transaction commits all payloads', async () => {
  using db = database()
  const { record_id: id, revision } = await localStage(db)
  const result = await saveTaskFlow(
    'stage-update',
    [update(id, revision), update(id, revision + 1)],
    options(db),
  )
  expect(result.map(({ revisions }) => revisions[id])).toEqual([revision + 1, revision + 2])
  expect(sqliteTaskFlowLocalStore(db).stageRevision(id)).toBe(revision + 2)
})

test.each(['hosted write', 'payload iterator'] as const)(
  'opens no local transaction after a failed %s',
  async (failure) => {
    using db = database()
    bindHosted(db)
    const writes: string[] = []
    const hooks: string[] = []
    const client: RecordTaskFlowClient = {
      updateTaskFlowStage: async ({ stages: [stage] }) => {
        writes.push(stage!.id)
        if (failure === 'hosted write') throw new Error('injected failure')
        return { revisions: { [stage!.id]: 2 } }
      },
    }
    function* payloads() {
      yield update('first', 1)
      expect(writes).toEqual(['first'])
      throw new Error('injected failure')
    }
    using transaction = spyOn(db, 'transaction')
    await expect(
      saveTaskFlow('stage-update', payloads(), {
        ...options(db, client),
        settled: () => {
          hooks.push('settled')
        },
        between: () => {
          hooks.push('between')
        },
        before: () => {
          hooks.push('before')
        },
        after: () => {
          hooks.push('after')
        },
      }),
    ).rejects.toThrow('injected failure')
    expect(writes).toEqual(['first'])
    expect(hooks).toEqual([])
    expect(transaction).not.toHaveBeenCalled()
  },
)

test.each([true, false])(
  'settled returns early only when it supplies a value (%s)',
  async (early) => {
    using db = database()
    bindHosted(db)
    using transaction = spyOn(db, 'transaction')
    const result = await saveTaskFlow(
      'compose',
      { requestId: newRecordId() },
      {
        ...options(db, {
          composeTaskFlow: async () => ({ revisions: {}, stage: { id: 'stage', number: 1 } }),
        }),
        settled: (hosted) => (hosted?.stage && early ? false : undefined),
        before: () => expect(db.inTransaction).toBeTrue(),
        after: () => true,
      },
    )
    expect(result).toBe(!early)
    expect(transaction).toHaveBeenCalledTimes(early ? 0 : 1)
  },
)

test('workflow selectors expose no generic write operation in their types', () => {
  type ExposesWrite<Store> = 'write' extends keyof Store ? true : false
  const local: ExposesWrite<ReturnType<typeof taskFlowLocalStore>> = false
  const sqlite: ExposesWrite<ReturnType<typeof sqliteTaskFlowLocalStore>> = false
  using db = database()
  expect('write' in taskFlowLocalStore(db)).toBe(local)
  expect('write' in sqliteTaskFlowLocalStore(db)).toBe(sqlite)
})

test('a hosted install refuses a local apply that has no hosted result', () => {
  using db = database()
  bindHosted(db)
  expect(() => taskFlowLocalWrite(db).write('stage-update', update('first', 1), null)).toThrow(
    'returned no result',
  )
})

test('no local writer is given out while the record refuses writes', () => {
  using db = database()
  db.query('INSERT INTO record_install_binding (id,bound_at,record_origin) VALUES (1,?,?)').run(
    at,
    'https://other.example.test',
  )
  expect(() => taskFlowLocalWrite(db)).toThrow('https://other.example.test')
})
