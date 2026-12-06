import { afterAll, beforeAll, expect, test } from 'bun:test'
import type { PGlite } from '@electric-sql/pglite'
import type { SQL } from 'bun'
import { RECORD_PROJECTS_PAGE_LIMIT } from '../../../shared/record-paging-contract.ts'
import type { RecordProject } from '../../../shared/record-project-contract.ts'
import { createHostedRecordFixture, pgliteSql } from '../../test/fixtures/hosted-record.ts'
import { idleRecordApiDeps, idleSubjectDeps } from '../../test/fixtures/record-api.ts'
import { recordApiTestApp } from '../../test/fixtures/record-api-app.ts'
import { installRecordPool } from '../../test/fixtures/record-pool-injection.ts'
import { projectIdentityClient, type RecordClientRequest } from './record-api-client-paths.ts'
import type { RecordIdentity } from './record-auth.ts'
import { listRecordProjects } from './record-projects.ts'

const spaceId = '01990000-0000-7000-8000-000000027431'
const userId = '01990000-0000-7000-8000-000000027432'
const fixtureUrl = 'postgres://record-projects-paging.test/record'
const contractRoutes = ['GET /v1/projects/page'] as const
const projectPagePath = contractRoutes[0].slice('GET '.length)
type CapturedQuery = { statement: string; parameters: unknown[] }
type ExplainNode = { 'Index Name'?: string; Plans?: ExplainNode[] }
let database: PGlite
let restorePool: (() => void) | undefined
let captured: CapturedQuery[] = []

function capturingSql(base: SQL): SQL {
  return new Proxy(base, {
    apply(target, thisArg, args: Parameters<SQL>) {
      const result = Reflect.apply(target, thisArg, args)
      if (
        typeof result === 'object' &&
        result !== null &&
        'sql' in result &&
        'parameters' in result
      )
        captured.push({
          statement: String(result.sql),
          parameters: [...(result.parameters as unknown[])],
        })
      return result
    },
    get(target, property, receiver) {
      if (property === 'begin')
        return <T>(work: (tx: SQL) => Promise<T>) => target.begin((tx) => work(capturingSql(tx)))
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

const identity: RecordIdentity = {
  user: { id: userId, email: 'projects-paging@example.test' },
  activeSpaceId: spaceId,
  personalSpaceId: spaceId,
  memberships: [
    {
      space_id: spaceId,
      name: 'Projects paging',
      slug: 'projects-paging',
      role: 'owner',
      permission: 'write',
    },
  ],
}

const project = (number: number): RecordProject => ({
  id: `01990000-0000-7000-8000-${String(number).padStart(12, '0')}`,
  spaceId,
  spaceName: 'Projects paging',
  name: `project-${String(number).padStart(3, '0')}`,
  keyPrefixes: ['DEV'],
  stack: null,
  managedContext: false,
  repository: null,
  landingBranch: null,
  color: null,
  colorDark: null,
  revision: 1,
  retiredAt: null,
  canon: false,
  settings: {},
})

beforeAll(async () => {
  database = await createHostedRecordFixture({ spaceId, userId })
  restorePool = installRecordPool(fixtureUrl, capturingSql(pgliteSql(database)))
})

afterAll(async () => {
  restorePool?.()
  await database.close()
})

test('project client collects 2x cap plus one rows from /v1/projects/page', async () => {
  const rows = Array.from({ length: RECORD_PROJECTS_PAGE_LIMIT * 2 + 1 }, (_, index) =>
    project(index + 1),
  )
  const paths: string[] = []
  const request: RecordClientRequest = async <T>(
    path: string,
    init?: Parameters<RecordClientRequest>[1],
  ) => {
    paths.push(path)
    const pageNumber = paths.length - 1
    const body = {
      items: rows.slice(
        pageNumber * RECORD_PROJECTS_PAGE_LIMIT,
        (pageNumber + 1) * RECORD_PROJECTS_PAGE_LIMIT,
      ),
      nextCursor: pageNumber < 2 ? `cursor-${pageNumber + 1}` : null,
    }
    return (init?.schema ? init.schema(body) : body) as T
  }
  const client = projectIdentityClient(request)

  expect(await client.listProjects({ destinationSpaceId: spaceId })).toEqual(rows)
  expect(paths).toHaveLength(3)
  expect(paths[0]).toBe(`/v1/projects/page?spaceId=${spaceId}&limit=100`)
  expect(paths[1]).toContain('after=cursor-1')
  expect(paths[2]).toContain('after=cursor-2')
})

test('project route emits and follows its production cursor across two database pages', async () => {
  await database.exec(`
    INSERT INTO project
      (id,space_id,name,key_prefixes,canon,managed_context,require_clean_main,created_at)
    SELECT ('02990000-0000-7000-8000-' || lpad(value::text,12,'0'))::uuid,
      '${spaceId}'::uuid,'project-' || lpad(value::text,3,'0'),ARRAY['DEV'],false,false,true,now()
    FROM generate_series(1,${RECORD_PROJECTS_PAGE_LIMIT + 1}) AS value
  `)
  const app = recordApiTestApp(
    identity,
    { ...idleSubjectDeps(), ...idleRecordApiDeps() },
    {
      readProjects: (input: Parameters<typeof listRecordProjects>[0]) =>
        listRecordProjects({ ...input, url: fixtureUrl }),
    },
  )
  const firstResponse = await app.request(
    `${projectPagePath}?spaceId=${spaceId}&limit=${RECORD_PROJECTS_PAGE_LIMIT}`,
  )
  expect(firstResponse.status).toBe(200)
  const first = (await firstResponse.json()) as {
    items: unknown[]
    nextCursor: string | null
  }
  expect(first.items).toHaveLength(RECORD_PROJECTS_PAGE_LIMIT)
  expect(first.nextCursor).not.toBeNull()
  const secondResponse = await app.request(
    `${projectPagePath}?spaceId=${spaceId}&limit=${RECORD_PROJECTS_PAGE_LIMIT}&after=${encodeURIComponent(first.nextCursor!)}`,
  )
  expect(secondResponse.status).toBe(200)
  const second = (await secondResponse.json()) as {
    items: unknown[]
    nextCursor: string | null
  }
  expect(second.items).toHaveLength(1)
  expect(second.nextCursor).toBeNull()
})

test('project page refuses an over-cap limit and legacy projects refuse truncation', async () => {
  const rows = Array.from({ length: RECORD_PROJECTS_PAGE_LIMIT + 1 }, (_, index) =>
    project(index + 1),
  )
  const app = recordApiTestApp(
    identity,
    { ...idleSubjectDeps(), ...idleRecordApiDeps() },
    {
      readProjects: async () => [...rows],
    },
  )
  const overCap = await app.request(
    `/v1/projects/page?spaceId=${spaceId}&limit=${RECORD_PROJECTS_PAGE_LIMIT + 1}`,
  )
  expect(overCap.status).toBe(400)
  expect(await overCap.json()).toEqual({
    error: `project limit must be between 1 and ${RECORD_PROJECTS_PAGE_LIMIT}; send a smaller limit`,
  })
  const malformedAfter = await app.request(
    `/v1/projects/page?spaceId=${spaceId}&limit=1&after=not-a-cursor`,
  )
  expect(malformedAfter.status).toBe(400)
  expect(await malformedAfter.json()).toEqual({
    error: 'project after cursor is invalid; restart without after',
  })
  const malformedSpace = await app.request('/v1/projects/page?spaceId=not-a-uuid&limit=1')
  expect(malformedSpace.status).toBe(400)
  expect(await malformedSpace.json()).toEqual({
    error: 'project spaceId is invalid; correct spaceId and retry',
  })
  const missingSpace = await app.request('/v1/projects/page?limit=1')
  expect(missingSpace.status).toBe(400)
  expect(await missingSpace.json()).toEqual({
    error: 'project spaceId is required; send the destination spaceId',
  })
  const legacy = await app.request('/v1/projects')
  expect(legacy.status).toBe(409)
  expect(await legacy.json()).toEqual({
    error: 'project list exceeds the legacy response; upgrade the client to use /v1/projects/page',
  })
})

test('legacy /v1/projects keeps its array response below the cap', async () => {
  const rows = [project(1), project(2)]
  const app = recordApiTestApp(
    identity,
    { ...idleSubjectDeps(), ...idleRecordApiDeps() },
    {
      readProjects: async () => [...rows],
    },
  )
  const response = await app.request('/v1/projects')
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual(rows)
})

test('project paging query uses project_space_name_unique as record_actor', async () => {
  captured = []
  await database.exec(`
    SET ROLE record_actor;
    SELECT set_config('app.user_id','${userId}',false);
    SELECT set_config('app.space_id','${spaceId}',false);
    SET enable_seqscan=off;
  `)
  await listRecordProjects({
    url: fixtureUrl,
    userId,
    spaceId,
    limit: RECORD_PROJECTS_PAGE_LIMIT,
    after: { spaceId, name: 'project-000' },
  })
  const query = captured.find(({ statement }) => statement.includes('FROM project p'))
  expect(query, 'captured production project list query').toBeDefined()
  const result = await database.query<{ 'QUERY PLAN': Array<{ Plan: ExplainNode }> }>(
    `EXPLAIN (COSTS OFF, FORMAT JSON) ${query!.statement}`,
    query!.parameters,
  )
  const nodes = (node: ExplainNode): ExplainNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)]
  expect(
    nodes(result.rows[0]!['QUERY PLAN'][0]!.Plan).some(
      (node) => node['Index Name'] === 'project_space_name_unique',
    ),
    JSON.stringify(result.rows[0]),
  ).toBe(true)
})
