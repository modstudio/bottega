import { afterAll, beforeAll, expect, test } from 'bun:test'
import type { PGlite } from '@electric-sql/pglite'
import { createHostedRecordFixture, pgliteSql } from '../test/hosted-record-fixture.ts'
import { hostedRouteTestConfig } from '../test/hosted-route-fixture.ts'
import { listHostedDocumentPage } from './hosted-task-document-list.ts'
import { taskApi } from './task-api.ts'
import { readTaskDocumentRecords } from './task-document-inventory.ts'

const spaceId = '01990000-0000-7000-8000-000000003080'
const userId = '01990000-0000-7000-8000-000000003081'
const at = '2026-10-19T12:00:00.000Z'
const id = (value: number) => `01990000-0000-7000-8000-${String(value).padStart(12, '0')}`
let database: PGlite

beforeAll(async () => {
  database = await createHostedRecordFixture({ spaceId, userId })
  const document = (value: number, project: string, role: string, deleted: string) =>
    `('${id(value)}','${spaceId}','${project}','GAM-1',${value},${role},'Doc ${value}','Body ${value}','v${value}','${at}','${at}',${deleted})`
  await database.exec(`
    RESET ROLE;
    UPDATE space SET slug='declared-gamma-space' WHERE id='${spaceId}';
    INSERT INTO hub_task_document
      (id,space_id,project_name,task_key,number,role,title,body,version,created_at,updated_at,deleted_at)
    VALUES ${[
      document(1, 'gamma', `'plan'`, 'NULL'),
      document(2, 'gamma', 'NULL', 'NULL'),
      document(3, 'eta', 'NULL', 'NULL'),
      document(4, 'gamma', 'NULL', `'${at}'`),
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
    memberships: [{ space_id: spaceId, slug: 'declared-gamma-space', permission: 'read' }],
  })

const hosted = {
  baseUrl: 'https://hub.example.test',
  token: 'test',
  fetch: async (input: string, init?: RequestInit) =>
    (await taskApi(new Request(input, init), hostedRouteTestConfig, {
      fetch: whoami,
      documents: (_url, identity, filters) =>
        listHostedDocumentPage(pgliteSql(database), identity, filters),
    }))!,
}

test('every live hosted document is read once with its fields, and one project can be asked for', async () => {
  const all = await readTaskDocumentRecords(undefined, hosted)
  expect(all.map((row) => row.id)).toEqual([id(3), id(1), id(2)])
  expect(all[1]).toMatchObject({
    project: 'gamma',
    task_key: 'GAM-1',
    task_record_id: null,
    number: 1,
    role: 'plan',
    title: 'Doc 1',
    body: 'Body 1',
    version: 'v1',
  })
  expect(Date.parse(all[1]!.created_at)).toBe(Date.parse(at))
  expect(Date.parse(all[1]!.updated_at)).toBe(Date.parse(at))
  expect((await readTaskDocumentRecords('gamma', hosted)).map((row) => row.id)).toEqual([
    id(1),
    id(2),
  ])
})

test('a project the hosted record cannot be asked for is refused by name, never counted as empty', async () => {
  await expect(readTaskDocumentRecords('nowhere', hosted)).rejects.toThrow(
    "unknown project 'nowhere'",
  )
  await expect(readTaskDocumentRecords('beta', hosted)).rejects.toThrow(
    'project beta has no declared record space',
  )
})

test('a local-only install reads a project with no record space and refuses only an unknown one', async () => {
  expect(await readTaskDocumentRecords('beta')).toEqual([])
  await expect(readTaskDocumentRecords('nowhere')).rejects.toThrow("unknown project 'nowhere'")
})
