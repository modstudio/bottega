import { beforeEach, expect, test } from 'bun:test'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import { db, writeTransaction } from './db.ts'
import { pullHostedChanges } from './hosted-change-cache.ts'
import { hostedChangeQuarantineRows } from './hosted-change-quarantine.ts'
import type { HostedNote } from './hosted-notes.ts'
import type { HostedSend } from './hosted-reports.ts'
import type { HostedTask } from './hosted-tasks.ts'

beforeEach(resetFixtureStore)

const at = '2026-10-09T12:00:00.000Z'
const taskId = '01990000-0000-7000-8000-000000001270'
const sendId = '01990000-0000-7000-8000-000000001271'
const goodSendId = '01990000-0000-7000-8000-000000001272'
const noteId = '01990000-0000-7000-8000-000000001273'
const options = {
  baseUrl: 'https://hub.example.test',
  token: 'session',
  personalSpaceId: 'space-one',
  registeredProjects: [{ name: 'one', settings: { space: 'one' } }],
} as const
const identity = {
  userId: 'user-one',
  activeSpaceId: 'space-one',
  memberships: [{ spaceId: 'space-one', slug: 'one' }],
  capabilities: {
    recordChanges: true,
    projectNoteCounters: true,
    targetSpaceNotes: true,
  },
}

const task = (statusCategory: HostedTask['status_category'] | string): HostedTask =>
  ({
    id: taskId,
    key: 'DEV-1270',
    project: 'one',
    project_name: 'one',
    title: 'quarantine probe',
    status: 'open',
    status_category: statusCategory,
    parent_key: null,
    body: null,
    assignee: null,
    opened_at: at,
    closed_at: null,
    source: 'local',
    first_seen: at,
    last_seen: at,
    created_at: at,
    updated_at: at,
    deleted_at: null,
    next_document_number: 1,
  }) as HostedTask

const send = (): HostedSend => ({
  id: sendId,
  at,
  window: 'day',
  recipients: '["one@example.test"]',
  projects: '["one"]',
  items: 1,
  status: 'sent',
  error: null,
  test: 0,
  created_at: at,
  machine: 'machine-one',
  recipient_details: [{ user_id: null, name: 'One', email: 'one@example.test' }],
})

const note = (overrides: Partial<HostedNote> = {}): HostedNote => ({
  id: noteId,
  number: 1,
  project: 'one',
  project_name: 'one',
  text: 'snapshot note',
  area: null,
  anchors: '[]',
  sightings: 1,
  created_at: at,
  last_seen_at: at,
  stale_at: null,
  stale_reason: null,
  promoted_task: null,
  updated_at: at,
  deleted_at: null,
  ...overrides,
})

function snapshotFetch(input: {
  tasks?: unknown[]
  notes?: unknown[]
  projectCounters?: unknown[]
  sends?: unknown[]
}) {
  let feedCalls = 0
  return async (urlInput: string) => {
    const url = new URL(urlInput)
    if (url.pathname === '/v1/tasks/identity') return Response.json(identity)
    if (url.pathname === '/v1/changes') {
      feedCalls += 1
      return feedCalls === 1
        ? Response.json({ reset: true, cursor: 'horizon', tables: [] }, { status: 410 })
        : Response.json({ changes: [], cursor: 'horizon', lag: 0, more: false })
    }
    if (url.pathname === '/v1/tasks')
      return Response.json({
        tasks: input.tasks ?? [],
        comments: [],
        documents: [],
        statusEvents: [],
        cursor: '',
        more: false,
      })
    if (url.pathname === '/v1/notes')
      return Response.json({
        notes: input.notes ?? [],
        acknowledgements: [],
        projectCounters: input.projectCounters ?? [],
        cursor: '',
        more: false,
      })
    if (url.pathname === '/v1/sends')
      return Response.json({ sends: input.sends ?? [], cursor: null, more: false })
    throw new Error(`unexpected route ${url.pathname}`)
  }
}

function seedFeed(cursor = 'before') {
  writeTransaction((conn) => {
    conn
      .query('INSERT INTO setting(key,value) VALUES (?,?)')
      .run('collect.hosted-record-changes.cursor', cursor)
    conn
      .query('INSERT INTO setting(key,value) VALUES (?,?)')
      .run(
        'collect.hosted-record-changes.spaces',
        JSON.stringify({ task: ['space-one'], note: ['space-one'], send: ['space-one'] }),
      )
  })
}

function feed(changes: unknown[], cursors = ['after']) {
  let call = 0
  return async (input: string) => {
    const url = new URL(input)
    if (url.pathname === '/v1/tasks/identity') return Response.json(identity)
    if (url.pathname === '/v1/changes')
      return Response.json({
        changes,
        cursor: cursors[call++] ?? cursors.at(-1)!,
        lag: 0,
        more: false,
      })
    throw new Error(`unexpected route ${url.pathname}`)
  }
}

const badChange = () => ({
  table: 'hub_task',
  id: taskId,
  space: 'space-one',
  op: 'upsert',
  row: task('not-a-category'),
})

test('a constraint row is quarantined while the page continues and advances', async () => {
  seedFeed()
  await pullHostedChanges({
    ...options,
    fetch: feed([
      badChange(),
      { table: 'hub_send', id: sendId, space: 'space-one', op: 'upsert', row: send() },
    ]),
  })

  expect(
    db()
      .query<{ value: string }, [string]>('SELECT value FROM setting WHERE key=?')
      .get('collect.hosted-record-changes.cursor'),
  ).toEqual({ value: 'after' })
  expect(db().query('SELECT 1 FROM send WHERE record_id=?').get(sendId)).not.toBeNull()
  expect(db().query('SELECT 1 FROM task WHERE record_id=?').get(taskId)).toBeNull()
  expect(db().query('SELECT 1 FROM install_binding').get()).toBeNull()
  expect(hostedChangeQuarantineRows(db())).toEqual([
    expect.objectContaining({
      feed: 'task',
      spaceId: 'space-one',
      table: 'hub_task',
      rowId: taskId,
      constraintError: expect.stringContaining('CHECK constraint failed'),
      sightings: 1,
    }),
  ])
  expect(hostedChangeQuarantineRows(db())[0]!.rawChange).toContain('not-a-category')
})

test('seeing the same bad row again increments its quarantine sighting', async () => {
  seedFeed()
  let pass = 0
  const fetch = async (input: string) => {
    const url = new URL(input)
    if (url.pathname === '/v1/tasks/identity') return Response.json(identity)
    if (url.pathname === '/v1/changes')
      return Response.json({
        changes: [badChange()],
        cursor: pass++ ? 'after' : 'middle',
        lag: 0,
        more: false,
      })
    throw new Error(`unexpected route ${url.pathname}`)
  }

  await pullHostedChanges({ ...options, fetch })
  await pullHostedChanges({ ...options, fetch })

  expect(hostedChangeQuarantineRows(db())).toEqual([expect.objectContaining({ sightings: 2 })])
})

test('a later successful change clears the quarantine for that row', async () => {
  seedFeed()
  let pass = 0
  const fetch = async (input: string) => {
    const url = new URL(input)
    if (url.pathname === '/v1/tasks/identity') return Response.json(identity)
    if (url.pathname === '/v1/changes') {
      pass += 1
      return Response.json({
        changes: [
          {
            ...badChange(),
            row: task(pass === 1 ? 'not-a-category' : 'open'),
          },
        ],
        cursor: pass === 1 ? 'middle' : 'after',
        lag: 0,
        more: false,
      })
    }
    throw new Error(`unexpected route ${url.pathname}`)
  }

  await pullHostedChanges({ ...options, fetch })
  expect(hostedChangeQuarantineRows(db())).toHaveLength(1)
  await pullHostedChanges({ ...options, fetch })

  expect(hostedChangeQuarantineRows(db())).toEqual([])
  expect(db().query('SELECT status_category FROM task WHERE record_id=?').get(taskId)).toEqual({
    status_category: 'open',
  })
})

test('a pending-edit skip leaves the quarantine row in place', async () => {
  seedFeed()
  let pass = 0
  const fetch = async (input: string) => {
    const url = new URL(input)
    if (url.pathname === '/v1/tasks/identity') return Response.json(identity)
    if (url.pathname === '/v1/changes') {
      pass += 1
      return Response.json({
        changes: [{ ...badChange(), row: task(pass === 1 ? 'not-a-category' : 'open') }],
        cursor: pass === 1 ? 'middle' : 'after',
        lag: 0,
        more: false,
      })
    }
    throw new Error(`unexpected route ${url.pathname}`)
  }

  await pullHostedChanges({ ...options, fetch })
  writeTransaction((conn) =>
    conn
      .query(
        `INSERT INTO hosted_outbox (id,table_name,row_id,operation,queued_at,fields)
         VALUES (?,'hub_task',?,'upsert',?,NULL)`,
      )
      .run(Bun.randomUUIDv7(), taskId, at),
  )
  await pullHostedChanges({ ...options, fetch })

  expect(hostedChangeQuarantineRows(db())).toEqual([expect.objectContaining({ rowId: taskId })])
})

test('a constraint-violating task snapshot row is quarantined and later families apply', async () => {
  await pullHostedChanges({
    ...options,
    fetch: snapshotFetch({
      tasks: [task('not-a-category')],
      sends: [{ ...send(), id: goodSendId }],
    }),
  })

  expect(db().query('SELECT 1 FROM send WHERE record_id=?').get(goodSendId)).not.toBeNull()
  expect(hostedChangeQuarantineRows(db())).toEqual([
    expect.objectContaining({ feed: 'task', table: 'hub_task', rowId: taskId }),
  ])
})

test('a constraint-violating note snapshot row is quarantined and its page continues', async () => {
  await pullHostedChanges({
    ...options,
    fetch: snapshotFetch({
      notes: [note({ sightings: 0 })],
      projectCounters: [{ project: 'one', next: 8 }],
    }),
  })

  expect(db().query('SELECT next FROM note_counter WHERE project=?').get('one')).toEqual({
    next: 8,
  })
  expect(hostedChangeQuarantineRows(db())).toEqual([
    expect.objectContaining({ feed: 'note', table: 'hub_note', rowId: noteId }),
  ])
})

test('a constraint-violating send snapshot row is quarantined and the next send applies', async () => {
  await pullHostedChanges({
    ...options,
    fetch: snapshotFetch({
      sends: [
        { ...send(), status: 'invalid' },
        { ...send(), id: goodSendId },
      ],
    }),
  })

  expect(db().query('SELECT 1 FROM send WHERE record_id=?').get(goodSendId)).not.toBeNull()
  expect(hostedChangeQuarantineRows(db())).toEqual([
    expect.objectContaining({ feed: 'send', table: 'hub_send', rowId: sendId }),
  ])
})

test('an invalid task and its missing-parent child do not stop later changes', async () => {
  seedFeed()
  const commentId = Bun.randomUUIDv7()
  await pullHostedChanges({
    ...options,
    fetch: feed([
      badChange(),
      {
        table: 'hub_task_comment',
        id: commentId,
        space: 'space-one',
        op: 'upsert',
        row: {
          id: commentId,
          task_id: taskId,
          task_key: 'DEV-1270',
          project_name: 'one',
          body: 'child',
          created_at: at,
          updated_at: at,
          deleted_at: null,
        },
      },
      { table: 'hub_send', id: sendId, space: 'space-one', op: 'upsert', row: send() },
    ]),
  })
  expect(hostedChangeQuarantineRows(db()).map((row) => row.rowId)).toEqual([taskId, commentId])
  expect(db().query('SELECT 1 FROM send WHERE record_id=?').get(sendId)).not.toBeNull()

  writeTransaction((conn) =>
    conn
      .query(
        'INSERT INTO task(record_id,key,project,title,source,first_seen,last_seen) VALUES (?,?,?,?,?,?,?)',
      )
      .run(taskId, 'DEV-1270', 'one', 'local copy', 'local', at, at),
  )
  await pullHostedChanges({ ...options, fetch: feed([], ['final']) })
  expect(hostedChangeQuarantineRows(db()).map((row) => row.rowId)).toEqual([taskId])
  expect(
    db().query('SELECT task_record_id FROM task_comment WHERE record_id=?').get(commentId),
  ).toEqual({ task_record_id: taskId })
})

test.each([false, true])(
  'a pulled id meets a local key with pending creation %s',
  async (pending) => {
    seedFeed()
    const localId = Bun.randomUUIDv7()
    writeTransaction((conn) => {
      conn
        .query(
          'INSERT INTO task(record_id,key,project,title,source,first_seen,last_seen) VALUES (?,?,?,?,?,?,?)',
        )
        .run(localId, 'DEV-1270', 'one', 'local title', 'local', at, at)
      conn
        .query(
          'INSERT INTO task_comment(record_id,task_key,task_record_id,body,created_at) VALUES (?,?,?,?,?)',
        )
        .run(Bun.randomUUIDv7(), 'DEV-1270', localId, 'local comment', at)
      if (pending)
        conn
          .query(
            'INSERT INTO hosted_outbox(id,table_name,row_id,operation,queued_at) VALUES (?,?,?,?,?)',
          )
          .run(Bun.randomUUIDv7(), 'hub_task', localId, 'upsert', at)
    })
    await pullHostedChanges({ ...options, fetch: feed([{ ...badChange(), row: task('open') }]) })
    const expectedId = pending ? localId : taskId
    expect(db().query('SELECT record_id,title FROM task').get()).toEqual({
      record_id: expectedId,
      title: pending ? 'local title' : 'quarantine probe',
    })
    expect(db().query('SELECT task_record_id FROM task_comment').get()).toEqual({
      task_record_id: expectedId,
    })
    expect(hostedChangeQuarantineRows(db()).map((row) => row.constraintError)).toEqual(
      pending ? [expect.stringContaining('unsent')] : [],
    )
  },
)
