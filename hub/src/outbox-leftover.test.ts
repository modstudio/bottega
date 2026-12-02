import { beforeEach, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import { db, writeTransaction } from './db.ts'
import { observeTrackerTask } from './ingest/trackers.ts'
import {
  isRevisionlessLeftover,
  listHostedOutboxRows,
  revisionlessLeftoverRemedy,
} from './outbox-leftover.ts'

const at = '2026-10-11T12:00:00.000Z'
const leftoverReason = 'revisionless leftover: redo the edit against current state'

beforeEach(resetFixtureStore)

test('only revisioned tables on a hosted-configured install are leftovers', () => {
  expect(isRevisionlessLeftover('hub_task', 'hosted-configured')).toBe(true)
  expect(isRevisionlessLeftover('hub_note', 'hosted-configured')).toBe(true)
  expect(isRevisionlessLeftover('hub_interval', 'hosted-configured')).toBe(false)
  expect(isRevisionlessLeftover('hub_task', 'local-authoritative')).toBe(false)
})

test('hosted outbox keyset paging returns exact consecutive windows', () => {
  writeTransaction((conn) => {
    for (const id of ['a', 'b', 'c', 'd', 'e'])
      conn
        .query(
          `INSERT INTO hosted_outbox
           (id,table_name,row_id,operation,queued_at,quarantined_at,quarantine_reason)
           VALUES (?,'hub_task',?,'upsert',?,?,?)`,
        )
        .run(id, `row-${id}`, at, at, leftoverReason)
  })

  const first = listHostedOutboxRows(db(), 2, null).map(({ id }) => id)
  const second = listHostedOutboxRows(db(), 2, first.at(-1)!).map(({ id }) => id)
  const third = listHostedOutboxRows(db(), 2, second.at(-1)!).map(({ id }) => id)
  expect(first).toEqual(['a', 'b'])
  expect(second).toEqual(['c', 'd'])
  expect(third).toEqual(['e'])
  expect([...first, ...second, ...third]).toEqual(['a', 'b', 'c', 'd', 'e'])
})

test('revisionless leftover remedies use real task, comment, and note subjects', async () => {
  await observeTrackerTask(
    {
      externalId: 'tracker-DEV-1',
      key: 'DEV-1',
      project: 'fixture',
      title: 'Task',
      status: 'open',
      category: 'open',
      updatedAt: null,
      assignee: null,
    },
    at,
    [],
  )
  const taskId = db()
    .query<{ record_id: string }, []>(`SELECT record_id FROM task WHERE key='DEV-1'`)
    .get()!.record_id
  const commentId = Bun.randomUUIDv7()
  const noteId = Bun.randomUUIDv7()
  writeTransaction((conn) => {
    conn.query(`DELETE FROM hosted_outbox`).run()
    conn
      .query(
        `INSERT INTO task_comment(record_id,task_key,task_record_id,body,created_at)
         VALUES (?,'DEV-1',?,'body',?)`,
      )
      .run(commentId, taskId, at)
    conn
      .query(
        `INSERT INTO note(record_id,number,project,text,anchors,created_at,last_seen_at)
         VALUES (?,1,'fixture','text','[]',?,?)`,
      )
      .run(noteId, at, at)
    const insert = conn.query(
      `INSERT INTO hosted_outbox
       (id,table_name,row_id,operation,queued_at,quarantined_at,quarantine_reason)
       VALUES (?,?,?,?,?,?,?)`,
    )
    insert.run('task', 'hub_task', taskId, 'upsert', at, at, leftoverReason)
    insert.run('comment', 'hub_task_comment', commentId, 'upsert', at, at, leftoverReason)
    insert.run('note', 'hub_note', noteId, 'upsert', at, at, leftoverReason)
    insert.run('delete', 'hub_task', Bun.randomUUIDv7(), 'delete', at, at, leftoverReason)
    insert.run('missing-note', 'hub_note', Bun.randomUUIDv7(), 'upsert', at, at, leftoverReason)
  })
  const rows = new Map(listHostedOutboxRows(db(), 10, null).map((entry) => [entry.id, entry]))

  expect(revisionlessLeftoverRemedy(db(), rows.get('task')!)).toBe(
    `${PLATFORM_SLUG} task show DEV-1; redo the edit`,
  )
  expect(revisionlessLeftoverRemedy(db(), rows.get('comment')!)).toBe(
    `${PLATFORM_SLUG} task show DEV-1; redo the edit`,
  )
  expect(revisionlessLeftoverRemedy(db(), rows.get('note')!)).toBe(
    `${PLATFORM_SLUG} note list --project fixture; redo the edit`,
  )
  expect(revisionlessLeftoverRemedy(db(), rows.get('delete')!)).toBe(
    'the local row is gone, so there is nothing to redo',
  )
  expect(revisionlessLeftoverRemedy(db(), rows.get('missing-note')!)).toBe(
    'the local row is gone, so there is nothing to redo',
  )
  expect(revisionlessLeftoverRemedy(db(), rows.get('missing-note')!)).not.toContain('null')
})
