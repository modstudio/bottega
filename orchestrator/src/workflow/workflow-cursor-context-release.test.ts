import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { CONTEXT_ITEM_KINDS } from '../../../shared/context-item-vocabulary.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { listLocalContextItems } from '../doc/context-item-store-sqlite.ts'
import { cursorContextHolder } from '../doc/doc-subjects.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import { composeWorkflowWithCursor, writeFinishingWorkflowAdvance } from './workflow-cursor.ts'
import { abandonCursor, database } from './workflow-cursor-test.fixture.ts'

const context = { session: 'session-release', taskRecordId: 'task-DEV-RELEASE' }
const args = { key: 'DEV-RELEASE', branch: 'DEV-RELEASE-work', worktree: '/tmp/DEV-RELEASE' }

async function openCursorWithItems(d: Database): Promise<string> {
  await composeWorkflowWithCursor('flow', 'fixture', 'default', args, context, d, {}, {})
  const { record_id } = d
    .query<{ record_id: string }, []>('SELECT record_id FROM workflow_cursor')
    .get()!
  const holder = cursorContextHolder(record_id)
  for (const kind of CONTEXT_ITEM_KINDS)
    d.query(
      `INSERT INTO context_item(record_id,holder_kind,holder_id,slug,kind,body,source,created_at,updated_at)
       VALUES (?,'cursor',?,?,?,'body','test',?,?)`,
    ).run(newRecordId(), record_id, kind, kind, new Date().toISOString(), new Date().toISOString())
  return holder
}

const kinds = (holder: string, d: Database) =>
  listLocalContextItems(holder, d).map((item) => item.kind)

test('an abandoned cursor loses its temporary items and keeps rulings', async () => {
  const d = database()
  const holder = await openCursorWithItems(d)

  await abandonCursor('flow', 'fixture', 'default', args, 'not needed', context, d)

  expect(kinds(holder, d)).toEqual(['ruling'])
})

test('a finished cursor loses its temporary items and keeps rulings', async () => {
  const d = database()
  const holder = await openCursorWithItems(d)
  const { record_id } = d
    .query<{ record_id: string }, []>('SELECT record_id FROM workflow_cursor')
    .get()!

  await writeFinishingWorkflowAdvance({
    row: (await taskFlowReadStore(d).stageByRecordId(record_id))!,
    closed: [],
    deleteTextIds: [],
    callerSession: context.session,
    database: d,
  })

  expect(d.query('SELECT state FROM workflow_cursor').get()).toEqual({ state: 'done' })
  expect(kinds(holder, d)).toEqual(['ruling'])
})
