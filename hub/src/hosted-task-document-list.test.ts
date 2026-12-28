import { afterAll, beforeAll, expect, test } from 'bun:test'
import type { PGlite } from '@electric-sql/pglite'
import { PLATFORM_NAME } from '../../shared/brand.ts'
import { createHostedRecordFixture, pgliteSql } from '../test/hosted-record-fixture.ts'
import { hostedRouteTestConfig } from '../test/hosted-route-fixture.ts'
import { listHostedDocumentPage } from './hosted-task-document-list.ts'
import { taskApi } from './task-api.ts'
import { hostedListDocuments } from './task-client.ts'

const spaceId = '01990000-0000-7000-8000-000000003069'
const userId = '01990000-0000-7000-8000-000000003070'
const at = '2026-10-19T12:00:00.123456Z'
const id = (value: number) => `01990000-0000-7000-8000-${String(value).padStart(12, '0')}`
let database: PGlite

beforeAll(async () => {
  database = await createHostedRecordFixture({ spaceId, userId })
  const document = (value: number, project: string, deleted: string) =>
    `('${id(value)}','${spaceId}','${project}','DEV-1',${value},'Doc ${value}','Body','v1','${at}','${at}',${deleted})`
  await database.exec(`
    RESET ROLE;
    INSERT INTO hub_task_document
      (id,space_id,project_name,task_key,number,title,body,version,created_at,updated_at,deleted_at)
    VALUES ${[
      document(1, PLATFORM_NAME, 'NULL'),
      document(2, PLATFORM_NAME, 'NULL'),
      document(3, 'other', 'NULL'),
      document(4, PLATFORM_NAME, `'${at}'`),
    ].join(',')};
    SET ROLE record_actor;
  `)
})

afterAll(async () => {
  if (database) await database.close()
})

const whoami = async () =>
  Response.json({
    user: { id: userId },
    activeSpaceId: spaceId,
    memberships: [{ space_id: spaceId, slug: 'active', permission: 'read' }],
  })

/** The client's request served by the route, one document to a page. */
const served = async (input: string, init?: RequestInit) => {
  const url = new URL(input)
  url.searchParams.set('limit', '1')
  const response = await taskApi(new Request(url, init), hostedRouteTestConfig, {
    fetch: whoami,
    documents: (_url, identity, filters) =>
      listHostedDocumentPage(pgliteSql(database), identity, filters),
  })
  return response!
}

const options = {
  baseUrl: 'https://hub.example.test',
  token: 'test',
  recordSpace: spaceId,
}

test('the client reads every live document of the space through capped pages', async () => {
  let pages = 0
  const read = (project?: string) =>
    hostedListDocuments(
      {
        ...options,
        fetch: (input, init) => {
          pages++
          return served(input, init)
        },
      },
      { project },
    )
  expect((await read()).map((row) => row.id)).toEqual([id(1), id(2), id(3)])
  expect(pages).toBe(3)
  expect((await read('other')).map((row) => row.id)).toEqual([id(3)])
})

test('a server without the route is refused, never read as no documents', async () => {
  await expect(
    hostedListDocuments({
      ...options,
      fetch: async () => Response.json({ error: 'task not found' }, { status: 404 }),
    }),
  ).rejects.toThrow('scripts/deploy/hosted api')
})
