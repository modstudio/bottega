import { afterAll, beforeAll, expect, test } from 'bun:test'
import type { PGlite } from '@electric-sql/pglite'
import type { SQL } from 'bun'
import {
  HOSTED_COMMENT_TABLE,
  HOSTED_DOCUMENT_TABLE,
  HOSTED_TASK_TABLE,
} from '../../shared/hosted-hub-tables.ts'
import { createHostedRecordFixture, pgliteSql } from '../test/hosted-record-fixture.ts'
import { applyHostedPushChangesInTransaction } from './hosted-push-changes.ts'
import {
  type HostedPushChange,
  type PushedComment,
  type PushedDocument,
  type PushedTask,
  parseHostedPushItem,
} from './push-contract.ts'

const spaceId = '01990000-0000-7000-8000-000000001500'
const userId = '01990000-0000-7000-8000-000000001501'
const projectId = '01990000-0000-7000-8000-000000001502'
const identity = { userId, spaceId }
const at = '2026-10-09T10:00:00.000Z'
const description = '## Objective\n\nWhat.\n\n## Acceptance criteria\n\n- [ ] Done.'
let database: PGlite
let minted = 0

const nextId = () => `01990000-0000-7000-8000-${String(++minted).padStart(12, '0')}`

const taskRow = (overrides: Partial<PushedTask> = {}): PushedTask => {
  const id = overrides.id ?? nextId()
  return {
    id,
    key: `DEV-${Number(id.slice(-12))}`,
    project: 'workshop',
    project_name: 'workshop',
    projectId,
    title: 'A point',
    status: 'open',
    status_category: 'open',
    parent_key: null,
    parent_id: null,
    body: description,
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
    ...overrides,
  }
}

const insertTask = (row: PushedTask, passedRefusals?: string[]): HostedPushChange => ({
  table: HOSTED_TASK_TABLE,
  id: row.id,
  op: 'upsert',
  row,
  expected_revision: 0,
  passedRefusals,
})

const comment = (task: PushedTask, body: string): HostedPushChange => {
  const row: PushedComment = {
    id: nextId(),
    task_key: task.key,
    task_id: task.id,
    project_name: 'workshop',
    body,
    actor_user_id: userId,
    created_at: at,
    updated_at: at,
    deleted_at: null,
  }
  return { table: HOSTED_COMMENT_TABLE, id: row.id, op: 'upsert', row, expected_revision: 0 }
}

const document = (task: PushedTask, overrides: Partial<PushedDocument> = {}): HostedPushChange => {
  const row: PushedDocument = {
    id: nextId(),
    number: 1,
    task_key: task.key,
    task_id: task.id,
    project_name: 'workshop',
    role: 'requirements',
    title: 'Requirements',
    body: 'Rules.',
    version: 'v1',
    created_at: at,
    updated_at: at,
    deleted_at: null,
    ...overrides,
  }
  return { table: HOSTED_DOCUMENT_TABLE, id: row.id, op: 'upsert', row, expected_revision: 0 }
}

const apply = (inputs: HostedPushChange[]) =>
  database.transaction(async (transaction) => {
    const sql = pgliteSql(transaction as unknown as PGlite)
    sql.unsafe = (async (statement: string) =>
      (await transaction.query(statement)).rows) as SQL['unsafe']
    const parsed = inputs.map((input) => {
      const item = parseHostedPushItem(JSON.parse(JSON.stringify(input)))
      if ('outcome' in item) throw new Error(item.outcome.reason)
      return item.input
    })
    return applyHostedPushChangesInTransaction(sql, identity, parsed)
  })

const statuses = async (inputs: HostedPushChange[]) =>
  (await apply(inputs)).map((outcome) => outcome.status)

const reason = async (input: HostedPushChange): Promise<string> => {
  const [outcome] = await apply([input])
  return outcome?.status === 'rejected' ? outcome.reason : `not rejected: ${outcome?.status}`
}

/** A stored row the shape rules would now refuse, as older writes left them. */
async function legacyTask(overrides: Partial<PushedTask>): Promise<PushedTask> {
  const row = taskRow()
  await apply([insertTask(row)])
  const next = { ...row, ...overrides }
  await database.query(`UPDATE hub_task SET title=$1,body=$2,status_category=$3 WHERE id=$4`, [
    next.title,
    next.body,
    next.status_category,
    next.id,
  ])
  return next
}

const patch = async (
  row: PushedTask,
  fields: Array<keyof PushedTask>,
): Promise<HostedPushChange> => {
  const stored = await database.query<{ revision: string }>(
    `SELECT revision FROM hub_task WHERE id=$1`,
    [row.id],
  )
  const expectedRevision = Number(stored.rows[0]!.revision)
  return {
    table: HOSTED_TASK_TABLE,
    id: row.id,
    op: 'upsert',
    row,
    fields,
    expected_revision: expectedRevision,
  }
}

beforeAll(async () => {
  database = await createHostedRecordFixture({ spaceId, userId })
  await database.exec(`INSERT INTO project(id,space_id,name,created_at)
    VALUES ('${projectId}','${spaceId}','workshop',now())`)
})

afterAll(async () => {
  await database.close()
})

test('a refused row is rejected with rule and remedy and the rest of its batch applies', async () => {
  const bad = taskRow({ title: 'x'.repeat(81) })
  const good = taskRow()
  const outcomes = await apply([insertTask(bad), insertTask(good), comment(good, 'Done.')])
  expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'applied', 'applied'])
  const refused = outcomes[0]?.status === 'rejected' ? outcomes[0].reason : ''
  expect(refused).toContain('a title is at most 80 characters')
  expect(refused).toContain(`task set ${bad.key}`)
  expect(refused).toContain('task.title-shape')
})

test('a passed refusal is applied', async () => {
  const row = taskRow({ title: 'x'.repeat(81) })
  expect(await statuses([insertTask(row, ['task.title-shape'])])).toEqual(['applied'])
})

test('an open task with a stored non-conforming title still takes a status change', async () => {
  const row = await legacyTask({ title: 'x'.repeat(81) })
  const changed = { ...row, status: 'active', status_category: 'active' as const }
  expect(await statuses([await patch(changed, ['status', 'status_category'])])).toEqual(['applied'])
})

test('another tracker task and a finished task are not judged', async () => {
  const mirrored = taskRow({ source: 'mcp', title: 'x'.repeat(81), body: null })
  const closed = await legacyTask({ status_category: 'done' })
  expect(await statuses([insertTask(mirrored), comment(closed, 'x'.repeat(1001))])).toEqual([
    'applied',
    'applied',
  ])
})

test('an over-cap comment is refused', async () => {
  const task = taskRow()
  await apply([insertTask(task)])
  expect(await reason(comment(task, 'x'.repeat(1001)))).toContain('at most 1000 characters')
})

test('a document is judged on its shape', async () => {
  const task = taskRow()
  await apply([insertTask(task)])
  expect(await reason(document(task, { body: '## Status\n\nx' }))).toContain("no '## Status'")
})

test('a document whose title disagrees with its type is refused', async () => {
  const task = taskRow()
  await apply([insertTask(task)])
  const refused = await reason(document(task, { role: 'plan', title: 'Findings', body: 'Steps.' }))
  expect(refused).toContain(`task doc put ${task.key}`)
})

test('a second home for requirements is refused from either side', async () => {
  const withSection = `## Objective\n\nWhat.\n\n## Requirements\n\n- R.\n\n## Acceptance criteria\n\n- [ ] Done.`
  const sectioned = taskRow({ body: withSection })
  await apply([insertTask(sectioned)])
  expect(await reason(document(sectioned))).toContain('never both')

  const documented = taskRow()
  expect(await statuses([insertTask(documented), document(documented)])).toEqual([
    'applied',
    'applied',
  ])
  const changed = { ...documented, body: withSection }
  const refused = await reason(await patch(changed, ['body']))
  expect(refused).toContain('never both')
  expect(refused).toContain(`task doc show ${documented.key}`)
})

/** The same row pushed again as an update of what is stored. */
async function update(
  change: HostedPushChange,
  overrides: Partial<PushedComment> | Partial<PushedDocument>,
): Promise<HostedPushChange> {
  const column = change.table === HOSTED_DOCUMENT_TABLE ? 'version' : 'revision'
  const stored = await database.query<{ guard: string }>(
    `SELECT ${column} AS guard FROM ${change.table} WHERE id=$1`,
    [change.id],
  )
  const guard = stored.rows[0]!.guard
  return {
    ...change,
    row: {
      ...(change as { row: object }).row,
      ...overrides,
      updated_at: '2026-10-09T11:00:00.000Z',
    },
    expected_revision: column === 'version' ? guard : Number(guard),
  } as HostedPushChange
}

test('a stored comment changed past the cap is rejected with its remedy', async () => {
  const task = taskRow()
  const original = comment(task, 'Done.')
  expect(await statuses([insertTask(task), original])).toEqual(['applied', 'applied'])
  const refused = await reason(await update(original, { body: 'x'.repeat(1001) }))
  expect(refused).toContain('at most 1000 characters')
  expect(refused).toContain(`task comment ${task.key}`)
})

test('a stored document changed to a non-conforming body is rejected with the update form', async () => {
  const task = taskRow()
  const original = document(task)
  expect(await statuses([insertTask(task), original])).toEqual(['applied', 'applied'])
  const refused = await reason(await update(original, { body: '## Status\n\nx', version: 'v2' }))
  expect(refused).toContain("no '## Status'")
  expect(refused).toContain(`task doc set ${task.key}/1 --body-file <path> --version v1`)
  expect(refused).not.toContain('task doc put')
})

test('an unchanged legacy body is accepted when another field changes', async () => {
  const task = taskRow()
  const original = document(task, { role: 'plan', title: 'Plan' })
  expect(await statuses([insertTask(task), original])).toEqual(['applied', 'applied'])
  const body = '## Status\n\nx'
  await database.query(`UPDATE hub_task_document SET body=$1 WHERE id=$2`, [body, original.id])
  const changed = await update(original, { body, version: 'v2' })
  expect(await statuses([changed])).toEqual(['applied'])
})
