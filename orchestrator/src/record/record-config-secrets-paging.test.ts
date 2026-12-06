import { afterAll, beforeAll, expect, test } from 'bun:test'
import type { PGlite } from '@electric-sql/pglite'
import type { SQL } from 'bun'
import { configClient } from '../../../shared/config-client.ts'
import { resolveHostedCredential } from '../../../shared/credential-value.ts'
import { createHostedRecordFixture, pgliteSql } from '../../test/fixtures/hosted-record.ts'
import { idleRecordApiDeps, idleSubjectDeps } from '../../test/fixtures/record-api.ts'
import { recordApiTestApp } from '../../test/fixtures/record-api-app.ts'
import { installRecordPool } from '../../test/fixtures/record-pool-injection.ts'
import type { RecordIdentity } from './record-auth.ts'
import { CONFIG_SECRETS_PAGE_LIMIT, listConfigSecrets } from './record-config.ts'

const spaceId = '01990000-0000-7000-8000-000000027421'
const userId = '01990000-0000-7000-8000-000000027422'
const fixtureUrl = 'postgres://config-secrets-paging.test/record'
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
  user: { id: userId, email: 'config-secrets-paging@example.test' },
  activeSpaceId: spaceId,
  personalSpaceId: spaceId,
  memberships: [
    {
      space_id: spaceId,
      name: 'Config secrets paging',
      slug: 'config-secrets-paging',
      role: 'owner',
      permission: 'write',
    },
  ],
}

const secret = (number: number) => ({
  id: `01990000-0000-7000-8000-${String(number).padStart(12, '0')}`,
  key: `secret-${number}`,
  environment: 'local',
  scope: 'space' as const,
  projectId: null,
  provider: 'typesafe',
  name: 'worker',
  type: 'api-key',
  hint: 'configured',
  mode: 'default' as const,
  reachSpaceIds: null,
  dekId: 'dek-a',
  rowVersion: 1,
  updatedAt: '2026-12-06T00:00:00.000Z',
})

beforeAll(async () => {
  database = await createHostedRecordFixture({ spaceId, userId })
  restorePool = installRecordPool(fixtureUrl, capturingSql(pgliteSql(database)))
})

afterAll(async () => {
  restorePool?.()
  await database.close()
})

test('config secret client collects 2x cap plus one rows across every page', async () => {
  const rows = Array.from({ length: CONFIG_SECRETS_PAGE_LIMIT * 2 + 1 }, (_, index) =>
    secret(index + 1),
  )
  const paths: string[] = []
  const transport = async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    paths.push(`${url.pathname}${url.search}`)
    const after = url.searchParams.get('after')
    const start = after === null ? 0 : rows.findIndex((row) => row.id === after) + 1
    const items = rows.slice(start, start + CONFIG_SECRETS_PAGE_LIMIT)
    return Response.json({
      items,
      nextCursor: start + items.length < rows.length ? items.at(-1)!.id : null,
    })
  }
  const client = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.example.test' },
    transport,
    'token',
  )

  const collected = await client.listSecrets('local', { destinationSpaceId: spaceId })
  expect(collected).toHaveLength(rows.length)
  expect(collected.map((row) => row.id).sort()).toEqual(rows.map((row) => row.id).sort())
  expect(paths).toHaveLength(3)
  expect(paths[0]).toBe('/v1/config/secrets?limit=100&environment=local')
  expect(paths[1]).toContain('after=01990000-0000-7000-8000-000000000100')
  expect(paths[2]).toContain('after=01990000-0000-7000-8000-000000000200')
})

test('resolveHostedCredential filters secret and preference requests by the complete address', async () => {
  const paths: string[] = []
  const transport = async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    paths.push(`${url.pathname}${url.search}`)
    if (url.pathname === '/v1/whoami')
      return Response.json({
        user: { id: userId },
        activeSpaceId: spaceId,
        personalSpaceId: spaceId,
        memberships: [],
      })
    if (url.pathname === '/v1/config/credential-preferences') {
      const expected = {
        projectId: '',
        provider: 'typesafe',
        name: 'worker',
        type: 'api-key',
        mode: 'default',
        environment: 'local',
      }
      if (Object.entries(expected).some(([key, value]) => url.searchParams.get(key) !== value))
        return Response.json({ error: 'unfiltered preference request' }, { status: 500 })
      return Response.json({ items: [] })
    }
    if (url.pathname === '/v1/config/secrets') return Response.json({ items: [], nextCursor: null })
    return Response.json({ error: 'unexpected route' }, { status: 500 })
  }
  const client = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.example.test' },
    transport,
    'token',
  )
  await resolveHostedCredential(
    {
      provider: 'typesafe',
      name: 'worker',
      type: 'api-key',
      mode: 'default',
      environment: 'local',
      projectId: null,
      spaceName: 'config-secrets-paging',
      destinationSpaceId: spaceId,
    },
    client,
  )
  const secretPaths = paths.filter((path) => path.startsWith('/v1/config/secrets?'))
  expect(secretPaths.length).toBeGreaterThan(0)
  for (const path of secretPaths) {
    const query = new URL(path, 'https://record.example.test').searchParams
    expect(query.get('provider')).toBe('typesafe')
    expect(query.get('name')).toBe('worker')
  }
  expect(paths).not.toContain('/v1/config/secrets')
  expect(paths).not.toContain('/v1/config/credential-preferences')
})

test('credential preference route validates and delegates the complete address key', async () => {
  let received: Record<string, unknown> | null = null
  const app = recordApiTestApp(
    identity,
    { ...idleSubjectDeps(), ...idleRecordApiDeps() },
    {
      listCredentialPreferences: async () => {
        throw new Error('keyed preference reads must not list')
      },
      readCredentialPreferences: async (input: Record<string, unknown>) => {
        received = input
        return []
      },
    },
  )
  const query = new URLSearchParams({
    projectId: '',
    provider: 'typesafe',
    name: 'worker',
    type: 'api-key',
    mode: 'default',
    environment: 'local',
  })
  const response = await app.request(`/v1/config/credential-preferences?${query}`)
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ items: [] })
  expect(received).toMatchObject({
    projectId: null,
    provider: 'typesafe',
    name: 'worker',
    type: 'api-key',
    mode: 'default',
    environment: 'local',
  })
})

test('config secret route emits and follows its production cursor across two database pages', async () => {
  const dekId = '02990000-0000-7000-8000-000000000001'
  await database.exec(`
    INSERT INTO secret_dek (id,space_id,version,created_at)
    VALUES ('${dekId}'::uuid,'${spaceId}'::uuid,1,now());
    INSERT INTO config_secret
      (id,space_id,user_id,project_id,key,environment,dek_id,row_version,envelope,updated_at)
    SELECT ('03990000-0000-7000-8000-' || lpad(value::text,12,'0'))::uuid,
      '${spaceId}'::uuid,NULL,NULL,'secret-' || value,'local','${dekId}'::uuid,1,
      decode('00','hex'),now()
    FROM generate_series(1,${CONFIG_SECRETS_PAGE_LIMIT + 1}) AS value
  `)
  const app = recordApiTestApp(
    identity,
    { ...idleSubjectDeps(), ...idleRecordApiDeps() },
    {
      listConfigSecrets: (input: Parameters<typeof listConfigSecrets>[0]) =>
        listConfigSecrets({ ...input, url: fixtureUrl }),
    },
  )
  const firstResponse = await app.request(
    `/v1/config/secrets?limit=${CONFIG_SECRETS_PAGE_LIMIT}&environment=local`,
  )
  expect(firstResponse.status).toBe(200)
  const first = (await firstResponse.json()) as {
    items: unknown[]
    nextCursor: string | null
  }
  expect(first.items).toHaveLength(CONFIG_SECRETS_PAGE_LIMIT)
  expect(first.nextCursor).not.toBeNull()
  const secondResponse = await app.request(
    `/v1/config/secrets?limit=${CONFIG_SECRETS_PAGE_LIMIT}&environment=local&after=${first.nextCursor}`,
  )
  expect(secondResponse.status).toBe(200)
  const second = (await secondResponse.json()) as {
    items: unknown[]
    nextCursor: string | null
  }
  expect(second.items).toHaveLength(1)
  expect(second.nextCursor).toBeNull()
})

test('config secret route refuses an over-cap limit and a truncated legacy request with remedies', async () => {
  const rows = Array.from({ length: CONFIG_SECRETS_PAGE_LIMIT + 1 }, (_, index) =>
    secret(index + 1),
  )
  const app = recordApiTestApp(
    identity,
    { ...idleSubjectDeps(), ...idleRecordApiDeps() },
    {
      listConfigSecrets: async () => [...rows],
    },
  )
  const overCap = await app.request(`/v1/config/secrets?limit=${CONFIG_SECRETS_PAGE_LIMIT + 1}`)
  expect(overCap.status).toBe(400)
  expect(await overCap.json()).toEqual({
    error: `config secret limit must be between 1 and ${CONFIG_SECRETS_PAGE_LIMIT}; send a smaller limit`,
  })
  const legacy = await app.request('/v1/config/secrets')
  expect(legacy.status).toBe(409)
  expect(await legacy.json()).toEqual({
    error: 'config secret list exceeds the legacy response; upgrade the client to use paging',
  })
})

test('config secret paging query uses config_secret_pkey as record_actor', async () => {
  captured = []
  await database.exec(`
    SET ROLE record_actor;
    SELECT set_config('app.user_id','${userId}',false);
    SELECT set_config('app.space_id','${spaceId}',false);
    SET enable_seqscan=off;
    SET enable_sort=off;
  `)
  await listConfigSecrets({
    url: fixtureUrl,
    userId,
    spaceId,
    limit: CONFIG_SECRETS_PAGE_LIMIT,
    after: '00000000-0000-0000-0000-000000000001',
  })
  const query = captured.find(({ statement }) => statement.includes('FROM config_secret'))
  expect(query, 'captured production config secret list query').toBeDefined()
  const result = await database.query<{ 'QUERY PLAN': Array<{ Plan: ExplainNode }> }>(
    `EXPLAIN (COSTS OFF, FORMAT JSON) ${query!.statement}`,
    query!.parameters,
  )
  const nodes = (node: ExplainNode): ExplainNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)]
  expect(
    nodes(result.rows[0]!['QUERY PLAN'][0]!.Plan).some(
      (node) => node['Index Name'] === 'config_secret_pkey',
    ),
    JSON.stringify(result.rows[0]),
  ).toBe(true)
})
