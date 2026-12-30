import { afterAll, beforeAll, expect, test } from 'bun:test'
import type { PGlite } from '@electric-sql/pglite'
import type { SQL } from 'bun'
import { hostedTaskRow } from '../test/hosted-push-rows.ts'
import { createHostedRecordFixture, pgliteSql } from '../test/hosted-record-fixture.ts'
import { applyHostedPushChangesInTransaction } from './hosted-push-changes.ts'
import { listHostedPreviousVersions } from './hosted-task-document-revision.ts'
import { type HostedPushChange, parseHostedPushItem } from './push-contract.ts'
import { TASK_DOCUMENT_VERSION_PAGE } from './task-document-revision.ts'

const spaceId = '01990000-0000-7000-8000-000000001320'
const userId = '01990000-0000-7000-8000-000000001321'
const projectId = '01990000-0000-7000-8000-000000001322'
const taskId = '01990000-0000-7000-8000-000000001323'
const identity = { userId, spaceId }
const at = '2026-10-18T14:00:00.000Z'
let database: PGlite

const apply = (input: HostedPushChange) =>
  database.transaction(async (transaction) => {
    const parsed = parseHostedPushItem(input)
    if ('outcome' in parsed) throw new Error(parsed.outcome.reason)
    const sql = pgliteSql(transaction as unknown as PGlite)
    sql.unsafe = (async (statement: string) =>
      (await transaction.query(statement)).rows) as SQL['unsafe']
    return applyHostedPushChangesInTransaction(sql, identity, [parsed.input])
  })

const document = (id: string, number: number, role: string) => ({
  id,
  task_key: 'DEV-1',
  task_id: taskId,
  project_name: 'workshop',
  number,
  role,
  title: 'first title',
  body: 'first body',
  version: 'v1',
  created_at: at,
  updated_at: at,
  deleted_at: null,
})

/** `fields` names the changed columns, which is how a client patches; without it the row replaces. */
const push = (row: ReturnType<typeof document>, expected: string | number, fields?: string[]) =>
  apply({
    table: 'hub_task_document',
    id: row.id,
    op: 'upsert',
    row,
    ...(fields ? { fields } : {}),
    expected_revision: expected,
    // These documents carry their own titles, which the record refuses unpassed.
    passedRefusals: ['task.document-type'],
  })

const versions = async (id: string) =>
  (await listHostedPreviousVersions(pgliteSql(database), identity, id)).versions.map(
    ({ version, role, title, body }) => ({ version, role, title, body }),
  )

beforeAll(async () => {
  database = await createHostedRecordFixture({ spaceId, userId })
  await database.exec(`
    INSERT INTO project (id, space_id, name, created_at)
    VALUES ('${projectId}', '${spaceId}', 'workshop', now());
  `)
  await apply({
    table: 'hub_task',
    id: taskId,
    op: 'upsert',
    row: hostedTaskRow(taskId, 'DEV-1', projectId, 'mcp', { title: 'First' }),
    expected_revision: 0,
  })
})

afterAll(async () => {
  if (database) await database.close()
})

test('a body or title change to a Requirements document keeps the replaced values', async () => {
  const id = '01990000-0000-7000-8000-000000001324'
  const requirements = document(id, 1, 'requirements')
  await push(requirements, 0)
  const first = { version: 'v1', role: 'requirements', title: 'first title', body: 'first body' }
  const rewritten = { ...requirements, body: 'second body', version: 'v2' }
  await push(rewritten, 'v1')
  expect(await versions(id)).toEqual([first])
  await push({ ...rewritten, title: 'second title', version: 'v3' }, 'v2', ['title', 'version'])
  expect(await versions(id)).toEqual([{ ...first, version: 'v2', body: 'second body' }, first])
})

test('a change to a Research document keeps nothing', async () => {
  const id = '01990000-0000-7000-8000-000000001325'
  const research = document(id, 2, 'research')
  await push(research, 0)
  expect(await push({ ...research, body: 'second body', version: 'v2' }, 'v1')).toEqual([
    { id, status: 'applied' },
  ])
  expect(await versions(id)).toEqual([])
})

test('the record cursor continues with the older versions and repeats none', async () => {
  const id = '01990000-0000-7000-8000-000000001326'
  const plan = document(id, 3, 'plan')
  await push(plan, 0)
  for (let turn = 0; turn <= TASK_DOCUMENT_VERSION_PAGE; turn++)
    await push({ ...plan, body: `revision ${turn}`, version: `v${turn + 2}` }, `v${turn + 1}`)

  const read = (cursor?: string) =>
    listHostedPreviousVersions(pgliteSql(database), identity, id, { cursor })
  const first = await read()
  const rest = await read(first.nextCursor!)
  expect(first.versions).toHaveLength(TASK_DOCUMENT_VERSION_PAGE)
  expect(rest.versions.map((kept) => kept.version)).toEqual(['v1'])
  expect(rest.nextCursor).toBeNull()
})
