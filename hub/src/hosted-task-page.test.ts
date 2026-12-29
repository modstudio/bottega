import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import type { PGlite } from '@electric-sql/pglite'
import { PLATFORM_NAME } from '../../shared/brand.ts'
import { RECORD_SPACE_HEADER_NAME } from '../../shared/record-request-headers.ts'
import { createHostedRecordFixture, pgliteSql } from '../test/hosted-record-fixture.ts'
import { recordRouter } from './trpc/routers/record.ts'

const id = (value: number) => `01990000-0000-7000-8000-${String(value).padStart(12, '0')}`
const spaceId = id(3022)
const otherSpaceId = id(3023)
const userId = id(3024)
const at = '2026-10-19T12:00:00.000Z'
const originalFetch = globalThis.fetch
const originalRecordApiUrl = process.env.BOTTEGA_RECORD_API_URL
let database: PGlite

beforeAll(async () => {
  database = await createHostedRecordFixture({ spaceId, userId })
  const task = (n: number, space: string, key: string, parent: number | null, body = '') =>
    `('${id(n)}','${space}','${PLATFORM_NAME}','${key}','${PLATFORM_NAME}','${key}',${parent ? `'DEV-${parent - 100}','${id(parent)}'` : 'NULL,NULL'},'${body}','local','${at}','${at}','${at}','${at}')`
  await database.exec(`
    RESET ROLE;
    INSERT INTO space (id,name,slug,created_at) VALUES ('${otherSpaceId}','Other','other',now());
    INSERT INTO hub_task
      (id,space_id,project_name,key,project,title,parent_key,parent_id,body,source,first_seen,last_seen,created_at,updated_at)
    VALUES ${[
      task(101, spaceId, 'DEV-1', null),
      task(102, spaceId, 'DEV-2', 101, 'follows DEV-4'),
      task(103, spaceId, 'DEV-3', 102),
      task(104, spaceId, 'DEV-4', null),
      task(105, otherSpaceId, 'DEV-5', null),
      task(106, spaceId, 'DEV-6', null),
    ].join(',')};
    INSERT INTO hub_task_document
      (id,space_id,project_name,task_key,task_id,number,role,title,body,version,created_at,updated_at)
    VALUES ('${id(130)}','${spaceId}','${PLATFORM_NAME}','DEV-2','${id(102)}',1,'plan','Plan','then DEV-6','v1','${at}','${at}');
    SET ROLE record_actor;
  `)
})

afterAll(() => database.close())

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalRecordApiUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
  else process.env.BOTTEGA_RECORD_API_URL = originalRecordApiUrl
})

const itemReads: { url: URL; space: string | null; authorization: string | null }[] = []

function reader() {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  itemReads.length = 0
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname === '/v1/whoami')
      return Response.json({
        user: { id: userId },
        activeSpaceId: spaceId,
        personalSpaceId: null,
        memberships: [{ space_id: spaceId, slug: 'mirror', permission: 'read' }],
      })
    const headers = new Headers(init?.headers)
    itemReads.push({
      url,
      space: headers.get(RECORD_SPACE_HEADER_NAME),
      authorization: headers.get('authorization'),
    })
    return Response.json([{ id: 'choice', kind: 'ruling', body: 'Keep it', updatedAt: at }])
  }) as typeof fetch
  return recordRouter.createCaller({
    authorization: 'Bearer reader',
    recordDatabase: pgliteSql(database),
  })
}

test('task state is read for the task record with the reader credentials and space', async () => {
  const state = await reader().taskState({ key: 'DEV-2' })

  expect(state.items).toEqual([{ id: 'choice', kind: 'ruling', body: 'Keep it', updatedAt: at }])
  expect(itemReads.map((read) => [read.url.pathname, read.url.searchParams.get('holder')])).toEqual(
    [['/v1/context-items', `task:${id(102)}`]],
  )
  expect(itemReads[0]).toMatchObject({ space: spaceId, authorization: 'Bearer reader' })
})

test('task relations name the parent, the subtask and the mentioned task', async () => {
  const relations = await reader().taskRelations({ key: 'DEV-2' })

  expect(relations.ancestors.map((task) => task.key)).toEqual(['DEV-1'])
  expect(relations.children.map((task) => task.key)).toEqual(['DEV-3'])
  expect(relations.mentioned.map((task) => task.key)).toEqual(['DEV-4', 'DEV-6'])
})

test("another space's task is refused and its items are never requested", async () => {
  const caller = reader()
  for (const input of [{ key: 'DEV-5', spaceId: otherSpaceId }, { key: id(105) }]) {
    await expect(caller.taskState(input)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(caller.taskRelations(input)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  }
  expect(itemReads).toEqual([])
})
