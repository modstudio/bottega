import { Database } from 'bun:sqlite'
import { beforeEach, expect, spyOn, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { HUB_MIGRATION_BACKFILL_VALUES } from '../test/migration-values.ts'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import { db, writeTransaction } from './db.ts'
import { pullHostedChanges } from './hosted-change-cache.ts'
import { hostedChangeQuarantineRows } from './hosted-change-quarantine.ts'
import type { HostedTask } from './hosted-tasks.ts'
import { trackerTaskRecordId } from './ingest/tracker-row-plan.ts'
import { applyMigrations } from './migrations.ts'
import { queueHostedChange } from './outbox.ts'
import {
  isAdoptableStandIn,
  isKeyHeldError,
  persistTaskAdoptionsOn,
  setAsideTaskCanApply,
  type TaskKeyHolder,
  taskAdoptionCollisionCount,
} from './task-adoption.ts'
import { applyHostedTask } from './task-cache.ts'

test('task adoption re-keys a local task and cascades to its children', () => {
  const conn = new Database(':memory:')
  conn.exec('PRAGMA foreign_keys = ON')
  applyMigrations(conn, undefined, HUB_MIGRATION_BACKFILL_VALUES)
  conn.exec(`
    INSERT INTO task(record_id,key,project,source,first_seen,last_seen)
    VALUES ('old-id','DEV-895','${PLATFORM_SLUG}','mcp','2026-09-24','2026-09-24');
    INSERT INTO task_comment(record_id,task_key,task_record_id,body,created_at)
    VALUES ('comment-id','DEV-895','old-id','child','2026-09-24');
  `)

  expect(
    persistTaskAdoptionsOn(conn, [
      { table: 'task', project: PLATFORM_SLUG, key: 'DEV-895', id: 'hosted-id' },
    ]),
  ).toBe(0)
  expect(conn.query<{ record_id: string }, []>(`SELECT record_id FROM task`).get()?.record_id).toBe(
    'hosted-id',
  )
  expect(
    conn.query<{ task_record_id: string }, []>(`SELECT task_record_id FROM task_comment`).get()
      ?.task_record_id,
  ).toBe('hosted-id')
  conn.close()
})

test('task adoption records and skips a local id collision', () => {
  const conn = new Database(':memory:')
  applyMigrations(conn, undefined, HUB_MIGRATION_BACKFILL_VALUES)
  conn.exec(`
    INSERT INTO task(record_id,key,project,source,first_seen,last_seen) VALUES
      ('incoming-id','DEV-895','${PLATFORM_SLUG}','mcp','2026-09-24','2026-09-24'),
      ('hosted-id','OPS-21','stopal','mcp','2026-09-24','2026-09-24');
  `)
  const log = spyOn(console, 'error').mockImplementation(() => {})
  try {
    expect(
      persistTaskAdoptionsOn(conn, [
        { table: 'task', project: PLATFORM_SLUG, key: 'DEV-895', id: 'hosted-id' },
      ]),
    ).toBe(1)
    expect(taskAdoptionCollisionCount(conn)).toBe(1)
    expect(log).toHaveBeenCalledTimes(1)
  } finally {
    log.mockRestore()
    conn.close()
  }
})

beforeEach(resetFixtureStore)

const at = '2026-10-09T12:00:00.000Z'
const projectId = '01990000-0000-7000-8000-000000003100'
const taskId = '01990000-0000-7000-8000-000000003101'
const childId = '01990000-0000-7000-8000-000000003102'
const eventId = '01990000-0000-7000-8000-000000003103'
const goneId = '01990000-0000-7000-8000-000000003104'
const otherId = '01990000-0000-7000-8000-000000003105'
const standInId = trackerTaskRecordId(projectId, 'EXT-1', 'DEV-3101')

const holder: TaskKeyHolder = {
  record_id: standInId,
  source: 'mcp',
  project_record_id: projectId,
  external_id: 'EXT-1',
  key: 'DEV-3101',
}

test('only an unqueued collector stand-in is adoptable', () => {
  expect(isAdoptableStandIn(holder, false)).toBe(true)
  expect(isAdoptableStandIn(holder, true)).toBe(false)
  expect(isAdoptableStandIn({ ...holder, source: 'local' }, false)).toBe(false)
  expect(isAdoptableStandIn({ ...holder, record_id: otherId }, false)).toBe(false)
  expect(setAsideTaskCanApply(null, taskId, false)).toBe(true)
  expect(setAsideTaskCanApply({ ...holder, record_id: taskId }, taskId, false)).toBe(true)
  expect(setAsideTaskCanApply({ ...holder, record_id: otherId }, taskId, false)).toBe(false)
})

const hostedTask = (overrides: Partial<HostedTask> = {}): HostedTask => ({
  id: taskId,
  key: 'DEV-3101',
  project: 'one',
  project_name: 'one',
  projectId,
  title: 'record task',
  status: 'open',
  status_category: 'open',
  parent_key: null,
  body: null,
  assignee: null,
  opened_at: at,
  closed_at: null,
  source: 'mcp',
  first_seen: at,
  last_seen: at,
  created_at: at,
  updated_at: at,
  deleted_at: null,
  next_document_number: 1,
  ...overrides,
})

const statusEvent = {
  id: eventId,
  task_key: 'DEV-3101',
  task_id: taskId,
  project_name: 'one',
  at,
  from_status: null,
  to_status: 'open',
  created_at: at,
  updated_at: at,
  deleted_at: null,
}

const write = (sql: string) => writeTransaction((conn) => conn.exec(sql))

function insertHolder(recordId: string) {
  writeTransaction((conn) =>
    conn
      .query(
        `INSERT INTO task(record_id,external_id,key,project,project_record_id,source,first_seen,last_seen)
       VALUES (?,'EXT-1','DEV-3101','one',?,'mcp',?,?)`,
      )
      .run(recordId, projectId, at, at),
  )
}

test('a record task adopts a stand-in with everything attached to it', () => {
  insertHolder(standInId)
  write(`
    INSERT INTO task_comment(record_id,task_key,task_record_id,body,created_at)
    VALUES ('comment','DEV-3101','${standInId}','note','${at}');
    INSERT INTO task_document(record_id,task_key,task_record_id,number,title,body,version,created_at,updated_at)
    VALUES ('document','DEV-3101','${standInId}',1,'doc','body','v1','${at}','${at}');
    INSERT INTO task_status_event(record_id,task_key,task_record_id,at,to_status)
    VALUES ('event','DEV-3101','${standInId}','${at}','open');
    INSERT INTO interval(record_id,task_key,task_record_id,source,start_at,end_at,ref)
    VALUES ('interval','DEV-3101','${standInId}','orch','${at}','${at}','interval');
    INSERT INTO task(record_id,key,project,parent_key,parent_record_id,source,first_seen,last_seen)
    VALUES ('${childId}','DEV-3102','one','DEV-3101','${standInId}','mcp','${at}','${at}');
  `)

  writeTransaction((conn) => applyHostedTask(conn, hostedTask()))

  for (const table of ['task_comment', 'task_document', 'task_status_event', 'interval'])
    expect(db().query(`SELECT task_record_id FROM ${table}`).get()).toEqual({
      task_record_id: taskId,
    })
  expect(db().query('SELECT parent_record_id FROM task WHERE record_id=?').get(childId)).toEqual({
    parent_record_id: taskId,
  })
  expect(db().query(`SELECT record_id,title FROM task WHERE key='DEV-3101'`).all()).toEqual([
    { record_id: taskId, title: 'record task' },
  ])
})

const identity = {
  userId: 'user-one',
  activeSpaceId: 'space-one',
  memberships: [{ spaceId: 'space-one', slug: 'one' }],
  capabilities: { recordChanges: true, projectNoteCounters: true, targetSpaceNotes: true },
}

type Snapshot = { tasks?: HostedTask[]; statusEvents?: unknown[] }

async function pull(changes: unknown[] = [], snapshot: Snapshot = {}) {
  const fullPulls: string[] = []
  const report = await pullHostedChanges({
    baseUrl: 'https://hub.example.test',
    token: 'session',
    personalSpaceId: 'space-one',
    registeredProjects: [{ name: 'one', settings: { space: 'one' } }],
    fetch: async (input: string) => {
      const { pathname } = new URL(input)
      if (pathname === '/v1/tasks/identity') return Response.json(identity)
      if (pathname === '/v1/changes')
        return Response.json({ changes, cursor: 'after', lag: 0, more: false })
      if (pathname === '/v1/tasks') {
        fullPulls.push(pathname)
        return Response.json({
          tasks: [],
          comments: [],
          documents: [],
          statusEvents: [],
          ...snapshot,
          cursor: '',
          more: false,
        })
      }
      if (pathname === '/v1/notes')
        return Response.json({
          notes: [],
          acknowledgements: [],
          projectCounters: [],
          cursor: '',
          more: false,
        })
      if (pathname === '/v1/sends') return Response.json({ sends: [], cursor: null, more: false })
      throw new Error(`unexpected route ${pathname}`)
    },
  })
  return { fullPulls, task: report.families.find((family) => family.name === 'task')!.report }
}

function seedFeed(pulledSpaces = ['space-one']) {
  const settings = {
    'collect.hosted-record-changes.cursor': 'before',
    'collect.hosted-record-changes.spaces': JSON.stringify({
      task: pulledSpaces,
      note: ['space-one'],
      send: ['space-one'],
    }),
  }
  writeTransaction((conn) => {
    for (const [key, value] of Object.entries(settings))
      conn.query('INSERT INTO setting(key,value) VALUES (?,?)').run(key, value)
  })
}

const change = (table: string, row: { id: string }) => ({
  table,
  id: row.id,
  space: 'space-one',
  op: 'upsert',
  row,
})
const setAsidePage = [
  change('hub_task', hostedTask()),
  change('hub_task_status_event', statusEvent),
]
const setAsideIds = () => hostedChangeQuarantineRows(db()).map((row) => row.rowId)

test('a status event of a task set aside on the same feed page is skipped', async () => {
  seedFeed()
  insertHolder(otherId)

  const result = await pull(setAsidePage)

  expect(result.task.absentParentSkipped).toBe(1)
  expect(setAsideIds()).toEqual([taskId])
  expect(db().query('SELECT 1 FROM task_status_event').get()).toBeNull()
  expect(db().query('SELECT record_id FROM task').get()).toEqual({ record_id: otherId })
  expect(
    db().query(`SELECT value FROM setting WHERE key='collect.hosted-record-changes.cursor'`).get(),
  ).toEqual({ value: 'after' })
})

test('a status event of a task set aside in a full pull is skipped', async () => {
  seedFeed([])
  insertHolder(otherId)

  const result = await pull([], { tasks: [hostedTask()], statusEvents: [statusEvent] })

  expect(result.task.absentParentSkipped).toBe(1)
  expect(setAsideIds()).toEqual([taskId])
  expect(db().query('SELECT 1 FROM task_status_event').get()).toBeNull()
})

test('a set-aside task is retried by full pull and cleared, as is one the record dropped', async () => {
  seedFeed()
  insertHolder(otherId)
  await pull([
    change('hub_task', hostedTask()),
    change('hub_task', hostedTask({ id: goneId, title: 'since removed' })),
  ])
  write(`UPDATE task SET record_id='${standInId}'`)
  write(`UPDATE hosted_change_quarantine SET last_quarantined_at='${at}'`)

  const result = await pull([], { tasks: [hostedTask()], statusEvents: [statusEvent] })

  expect(result.fullPulls).toHaveLength(1)
  expect(setAsideIds()).toEqual([])
  expect(db().query('SELECT task_record_id FROM task_status_event').get()).toEqual({
    task_record_id: taskId,
  })
})

test('a holder that cannot be adopted triggers no full pull', async () => {
  seedFeed()
  insertHolder(standInId)
  writeTransaction((conn) =>
    queueHostedChange(conn, 'hub_task', standInId, 'upsert', at, ['title']),
  )
  await pull([change('hub_task', hostedTask())])

  const result = await pull()

  expect(result.fullPulls).toEqual([])
  expect(setAsideIds()).toEqual([taskId])
  expect(db().query('SELECT record_id FROM task').get()).toEqual({ record_id: standInId })
})

test('a pull resumed without its start time drops no set-aside row', async () => {
  seedFeed([])
  write(
    `INSERT INTO setting(key,value) VALUES ('collect.hosted-record-changes.snapshot.task.space-one','page-2')`,
  )
  write(`
    INSERT INTO hosted_change_quarantine
      (id,feed,space_id,table_name,row_id,raw_change,constraint_error,first_quarantined_at,last_quarantined_at,sightings)
    VALUES ('q','task','space-one','hub_task','${goneId}',
      '{"row":{"project":"one","key":"DEV-3104"}}','constraint','${at}','${at}',1)
  `)

  await pull()

  expect(setAsideIds()).toEqual([goneId])
})

test('only a held task key is a failure a retry can clear', () => {
  expect(isKeyHeldError('UNIQUE constraint failed: task.project, task.key')).toBe(true)
  expect(isKeyHeldError('CHECK constraint failed: status_category')).toBe(false)
})
