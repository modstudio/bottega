import { Database } from 'bun:sqlite'
import { beforeEach, expect, test } from 'bun:test'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import {
  collectorLegStates,
  collectorLegView,
  recordCollectorLegSuccess,
} from './collector-leg-state.ts'
import { db, writeTransaction } from './db.ts'
import { pullHostedChanges } from './hosted-change-cache.ts'
import {
  hostedChangeQuarantineRows,
  hostedChangeQuarantineSummary,
  recordHostedChangeQuarantine,
} from './hosted-change-quarantine.ts'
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

test('a pending-edit skip leaves the newest row available for replay', async () => {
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
  writeTransaction((conn) => conn.query('DELETE FROM hosted_outbox WHERE row_id=?').run(taskId))
  await pullHostedChanges({ ...options, fetch: feed([], ['final']) })
  expect(hostedChangeQuarantineRows(db())).toEqual([])
  expect(db().query('SELECT status_category FROM task WHERE record_id=?').get(taskId)).toEqual({
    status_category: 'open',
  })
})

test.each([undefined, 'retired'])(
  'a task with an absent row or unsupported source clears quarantine %s',
  async (source) => {
    seedFeed()
    writeTransaction((conn) =>
      recordHostedChangeQuarantine(
        conn,
        'task',
        'space-one',
        {
          ...badChange(),
          op: 'upsert',
          row: source ? ({ ...task('open'), source } as unknown as HostedTask) : undefined,
        },
        'prior failure',
        at,
      ),
    )
    await pullHostedChanges({ ...options, fetch: feed([]) })
    recordCollectorLegSuccess('hosted changes', at)
    expect(hostedChangeQuarantineRows(db())).toEqual([])
    expect(
      collectorLegView(collectorLegStates(), Date.parse(at), hostedChangeQuarantineSummary(db()))
        .collectorLegs,
    ).toEqual([
      expect.objectContaining({ source: 'hosted changes', status: 'current', quarantinedRows: 0 }),
    ])
  },
)

test('a quarantined child is not also counted as skipped or scheduled for a full pull', async () => {
  seedFeed()
  const id = Bun.randomUUIDv7()
  const fetch = feed([
    {
      table: 'hub_task_comment',
      id,
      space: 'space-one',
      op: 'upsert',
      row: {
        id,
        task_id: taskId,
        task_key: 'DEV-1270',
        project_name: 'one',
        body: 'child',
        created_at: at,
        updated_at: at,
        deleted_at: null,
      },
    },
  ])
  const result = await pullHostedChanges({
    ...options,
    fetch: (input) =>
      new URL(input).pathname.startsWith('/v1/tasks/') &&
      new URL(input).pathname !== '/v1/tasks/identity'
        ? Promise.resolve(Response.json({ error: 'task not found' }, { status: 404 }))
        : fetch(input),
  })
  expect(hostedChangeQuarantineRows(db()).map((row) => row.rowId)).toEqual([id])
  expect(result.families.find(({ name }) => name === 'task')?.report.absentParentSkipped).toBe(0)
  expect(
    db().query("SELECT value FROM setting WHERE key='collect.hosted-record-changes.pending'").get(),
  ).toEqual({ value: '[]' })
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

test('two rows holding the key and the hosted id remain intact', async () => {
  seedFeed()
  const localId = Bun.randomUUIDv7()
  writeTransaction((conn) => {
    const insert = conn.query(
      "INSERT INTO task(record_id,key,project,title,source,first_seen,last_seen) VALUES (?,?,'one',?,'local',?,?)",
    )
    insert.run(localId, 'DEV-1270', 'key holder', at, at)
    insert.run(taskId, 'DEV-1271', 'id holder', at, at)
  })
  await pullHostedChanges({ ...options, fetch: feed([{ ...badChange(), row: task('open') }]) })
  expect(db().query('SELECT record_id,key,title FROM task ORDER BY key').all()).toEqual([
    { record_id: localId, key: 'DEV-1270', title: 'key holder' },
    { record_id: taskId, key: 'DEV-1271', title: 'id holder' },
  ])
  expect(hostedChangeQuarantineRows(db())[0]?.constraintError).toContain(localId)
  expect(hostedChangeQuarantineRows(db())[0]?.constraintError).toContain('DEV-1271')
})

test('an adopted task keeps all local links with foreign-key cascades', async () => {
  seedFeed()
  const oldId = Bun.randomUUIDv7()
  writeTransaction((conn) => {
    conn
      .query(
        "INSERT INTO task(record_id,key,project,title,source,first_seen,last_seen,external_id) VALUES (?,'DEV-1270','one','local','local',?,?,'external')",
      )
      .run(oldId, at, at)
    conn
      .query(
        "INSERT INTO task(record_id,key,project,title,source,first_seen,last_seen,parent_key,parent_record_id) VALUES (?,'DEV-1271','one','child','local',?,?,'DEV-1270',?)",
      )
      .run(Bun.randomUUIDv7(), at, at, oldId)
    conn
      .query(
        "INSERT INTO task_document(record_id,task_key,task_record_id,number,title,body,version,created_at,updated_at) VALUES ('doc','DEV-1270',?,1,'title','body','v2',?,?)",
      )
      .run(oldId, at, at)
    conn
      .query(
        "INSERT INTO task_document_revision(record_id,task_record_id,document_record_id,replaced_version,title,body,replaced_at) VALUES ('revision',?,'doc','v1','title','old',?)",
      )
      .run(oldId, at)
    conn
      .query(
        "INSERT INTO task_status_event(record_id,task_key,task_record_id,at,to_status) VALUES ('event','DEV-1270',?,?,'open')",
      )
      .run(oldId, at)
    conn
      .query(
        "INSERT INTO interval(record_id,source,start_at,end_at,ref,task_record_id) VALUES ('interval','orch',?,?,'run',?)",
      )
      .run(at, at, oldId)
    conn
      .query(
        "INSERT INTO note(record_id,number,project,text,anchors,sightings,created_at,last_seen_at,promoted_task_record_id) VALUES ('note',1,'one','note','[]',1,?,?,?)",
      )
      .run(at, at, oldId)
    conn
      .query(
        "INSERT INTO question(record_id,number,run_record_id,root_run_record_id,task_record_id,workflow_task_record_id,asked_at) VALUES ('question',1,?,?,?,?,?)",
      )
      .run(Bun.randomUUIDv7(), Bun.randomUUIDv7(), oldId, oldId, at)
    conn
      .query(
        "INSERT INTO commit_key(sha,repo,task_key,at,task_record_id) VALUES ('sha','repo','DEV-1270',?,?)",
      )
      .run(at, oldId)
    conn
      .query(
        "INSERT INTO task_identity_claim(project,external_id,key,first_seen,last_seen) VALUES ('one','external','DEV-1270',?,?)",
      )
      .run(at, at)
  })
  await pullHostedChanges({ ...options, fetch: feed([{ ...badChange(), row: task('open') }]) })
  const refs = db()
    .query(`
    SELECT parent_record_id AS task_id FROM task WHERE key='DEV-1271'
    UNION ALL SELECT task_record_id FROM task_document
    UNION ALL SELECT task_record_id FROM task_document_revision
    UNION ALL SELECT task_record_id FROM task_status_event
    UNION ALL SELECT task_record_id FROM interval
    UNION ALL SELECT promoted_task_record_id FROM note
    UNION ALL SELECT task_record_id FROM question
    UNION ALL SELECT workflow_task_record_id FROM question
    UNION ALL SELECT task_record_id FROM commit_key
  `)
    .all()
  expect(refs).toEqual(Array.from({ length: 9 }, () => ({ task_id: taskId })))
  expect(db().query('SELECT external_id FROM task_identity_claim').get()).toEqual({
    external_id: 'external',
  })
  expect(db().query('SELECT external_id FROM task WHERE record_id=?').get(taskId)).toEqual({
    external_id: 'external',
  })
})

test('a pending task and its children all retry after the pending write is cleared', async () => {
  seedFeed()
  const localId = Bun.randomUUIDv7()
  const eventId = Bun.randomUUIDv7()
  writeTransaction((conn) => {
    conn
      .query(
        "INSERT INTO task(record_id,key,project,title,source,first_seen,last_seen) VALUES (?,'DEV-1270','one','local','local',?,?)",
      )
      .run(localId, at, at)
    conn
      .query(
        "INSERT INTO hosted_outbox(id,table_name,row_id,operation,queued_at) VALUES (?,'hub_task',?,'upsert',?)",
      )
      .run(Bun.randomUUIDv7(), localId, at)
  })
  const change = {
    table: 'hub_task_status_event',
    id: eventId,
    space: 'space-one',
    op: 'upsert',
    row: {
      id: eventId,
      task_key: 'DEV-1270',
      task_id: taskId,
      project_name: 'one',
      at,
      from_status: 'active',
      to_status: 'open',
      created_at: at,
      updated_at: at,
      deleted_at: null,
    },
  }
  await pullHostedChanges({
    ...options,
    fetch: feed([change, { ...badChange(), row: task('open') }]),
  })
  expect(hostedChangeQuarantineRows(db()).map((row) => row.rowId)).toEqual([taskId, eventId])
  writeTransaction((conn) => conn.query('DELETE FROM hosted_outbox WHERE row_id=?').run(localId))
  await pullHostedChanges({ ...options, fetch: feed([], ['final']) })
  expect(hostedChangeQuarantineRows(db())).toEqual([])
  expect(
    db().query('SELECT task_record_id FROM task_status_event WHERE record_id=?').get(eventId),
  ).toEqual({ task_record_id: taskId })
})

test('a locked store stops the pass without quarantining a valid row', async () => {
  seedFeed()
  const conn = db()
  const lock = new Database(conn.filename)
  const timeout = conn.query<{ timeout: number }, []>('PRAGMA busy_timeout').get()!.timeout
  conn.exec('PRAGMA busy_timeout=0')
  lock.exec('BEGIN IMMEDIATE')
  try {
    await expect(
      pullHostedChanges({
        ...options,
        fetch: feed([{ ...badChange(), row: task('open') }]),
      }),
    ).rejects.toThrow(/database is locked/i)
    expect(hostedChangeQuarantineRows(conn)).toEqual([])
    expect(
      conn
        .query('SELECT value FROM setting WHERE key=?')
        .get('collect.hosted-record-changes.cursor'),
    ).toEqual({ value: 'before' })
  } finally {
    lock.exec('ROLLBACK')
    lock.close()
    conn.exec(`PRAGMA busy_timeout=${timeout}`)
  }
})

test('one bad row of every feed kind leaves each valid change applied', async () => {
  seedFeed()
  const goodTask = { ...task('open'), id: Bun.randomUUIDv7(), key: 'DEV-1271' }
  const goodNote = { ...note(), id: Bun.randomUUIDv7(), number: 2 }
  const child = {
    task_key: goodTask.key,
    task_id: goodTask.id,
    project_name: 'one',
    created_at: at,
    updated_at: at,
    deleted_at: null,
  }
  const comment = { ...child, id: Bun.randomUUIDv7(), body: 'comment' }
  const document = {
    ...child,
    id: Bun.randomUUIDv7(),
    number: 1,
    role: null,
    title: 'doc',
    body: '',
    version: 'v1',
  }
  const event = { ...child, id: Bun.randomUUIDv7(), at, from_status: 'open', to_status: 'active' }
  const acknowledgement = {
    id: Bun.randomUUIDv7(),
    note_id: goodNote.id,
    session_id: Bun.randomUUIDv7(),
    acknowledged_at: at,
    sightings: 1,
    created_at: at,
    updated_at: at,
    deleted_at: null,
  }
  const fixtures = [
    ['hub_task', 'task', task('invalid'), goodTask],
    [
      'hub_task_comment',
      'task_comment',
      { ...comment, id: Bun.randomUUIDv7(), task_id: taskId },
      comment,
    ],
    [
      'hub_task_document',
      'task_document',
      { ...document, id: Bun.randomUUIDv7(), number: null },
      document,
    ],
    [
      'hub_task_status_event',
      'task_status_event',
      { ...event, id: Bun.randomUUIDv7(), task_id: taskId },
      event,
    ],
    ['hub_note', 'note', { ...note(), sightings: 0 }, goodNote],
    [
      'hub_note_acknowledgement',
      'note_acknowledgement',
      { ...acknowledgement, id: Bun.randomUUIDv7(), sightings: 0 },
      acknowledgement,
    ],
    ['hub_send', 'send', { ...send(), status: 'invalid' }, { ...send(), id: goodSendId }],
  ] as const

  await pullHostedChanges({
    ...options,
    fetch: feed(
      fixtures.flatMap(([table, , bad, good]) =>
        [bad, good].map((row) => ({ table, row, id: row.id, space: 'space-one', op: 'upsert' })),
      ),
    ),
  })

  expect(
    hostedChangeQuarantineRows(db())
      .map(({ rowId }) => rowId)
      .sort(),
  ).toEqual(fixtures.map(([, , bad]) => bad.id).sort())
  for (const [, table, , good] of fixtures)
    expect(db().query(`SELECT record_id FROM ${table} WHERE record_id=?`).get(good.id)).toEqual({
      record_id: good.id,
    })
})
