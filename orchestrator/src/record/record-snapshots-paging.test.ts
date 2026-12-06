import { afterAll, beforeAll, expect, test } from 'bun:test'
import type { PGlite } from '@electric-sql/pglite'
import type { SQL } from 'bun'
import { RECORD_SNAPSHOTS_PAGE_LIMIT } from '../../../shared/record-paging-contract.ts'
import { createHostedRecordFixture, pgliteSql } from '../../test/fixtures/hosted-record.ts'
import { idleRecordApiDeps, idleSubjectDeps } from '../../test/fixtures/record-api.ts'
import { recordApiTestApp } from '../../test/fixtures/record-api-app.ts'
import { installRecordPool } from '../../test/fixtures/record-pool-injection.ts'
import { recordApiClientOver } from './record-api-client.ts'
import type { RecordIdentity } from './record-auth.ts'
import { listRecordSnapshots } from './record-snapshots.ts'

const spaceId = '01990000-0000-7000-8000-000000027401'
const userId = '01990000-0000-7000-8000-000000027402'
const fixtureUrl = 'postgres://record-snapshots-paging.test/record'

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
  user: { id: userId, email: 'snapshots-paging@example.test' },
  activeSpaceId: spaceId,
  personalSpaceId: spaceId,
  memberships: [
    {
      space_id: spaceId,
      name: 'Snapshots paging',
      slug: 'snapshots-paging',
      role: 'owner',
      permission: 'write',
    },
  ],
}

const snapshot = (number: number) => ({
  id: `snapshot-${number}`,
  kind: 'state' as const,
  machineId: `01990000-0000-7000-8000-${String(number).padStart(12, '0')}`,
  machine: { shortName: `machine-${number}`, displayName: null },
  payload: { number },
  takenAt: '2026-12-06T00:00:00.000Z',
})

beforeAll(async () => {
  database = await createHostedRecordFixture({ spaceId, userId })
  restorePool = installRecordPool(fixtureUrl, capturingSql(pgliteSql(database)))
})

afterAll(async () => {
  restorePool?.()
  await database.close()
})

test('snapshot client collects 2x cap plus one rows across every page', async () => {
  const rows = Array.from({ length: RECORD_SNAPSHOTS_PAGE_LIMIT * 2 + 1 }, (_, index) =>
    snapshot(index + 1),
  )
  const paths: string[] = []
  const client = recordApiClientOver(async <T>(path: string) => {
    paths.push(path)
    const page = paths.length - 1
    const items = rows.slice(
      page * RECORD_SNAPSHOTS_PAGE_LIMIT,
      (page + 1) * RECORD_SNAPSHOTS_PAGE_LIMIT,
    )
    return {
      items,
      nextCursor: page < 2 ? `cursor-${page + 1}` : null,
    } as T
  })

  expect((await client.listSnapshots()).items).toEqual(rows)
  expect(paths).toHaveLength(3)
  expect(paths[0]).toBe('/v1/snapshots?limit=100')
  expect(paths[1]).toContain('after=cursor-1')
  expect(paths[2]).toContain('after=cursor-2')
})

test('snapshot route emits and follows its production cursor across two database pages', async () => {
  await database.exec(`
    INSERT INTO orch_snapshot (id,space_id,kind,machine_id,payload,taken_at)
    SELECT ('02990000-0000-7000-8000-' || lpad(value::text,12,'0'))::uuid,
      '${spaceId}'::uuid,'state',
      ('03990000-0000-7000-8000-' || lpad(value::text,12,'0'))::uuid,
      jsonb_build_object('number',value),now()
    FROM generate_series(1,${RECORD_SNAPSHOTS_PAGE_LIMIT + 1}) AS value
  `)
  const app = recordApiTestApp(
    identity,
    { ...idleSubjectDeps(), ...idleRecordApiDeps() },
    {
      listSnapshots: (input: Parameters<typeof listRecordSnapshots>[0]) =>
        listRecordSnapshots({ ...input, url: fixtureUrl }),
    },
  )
  const firstResponse = await app.request(`/v1/snapshots?limit=${RECORD_SNAPSHOTS_PAGE_LIMIT}`)
  expect(firstResponse.status).toBe(200)
  const first = (await firstResponse.json()) as {
    items: unknown[]
    nextCursor: string | null
  }
  expect(first.items).toHaveLength(RECORD_SNAPSHOTS_PAGE_LIMIT)
  expect(first.nextCursor).not.toBeNull()
  const secondResponse = await app.request(
    `/v1/snapshots?limit=${RECORD_SNAPSHOTS_PAGE_LIMIT}&after=${encodeURIComponent(first.nextCursor!)}`,
  )
  expect(secondResponse.status).toBe(200)
  const second = (await secondResponse.json()) as {
    items: unknown[]
    nextCursor: string | null
  }
  expect(second.items).toHaveLength(1)
  expect(second.nextCursor).toBeNull()
})

test('snapshot list refuses an over-cap limit and a truncated legacy request with remedies', async () => {
  const rows = Array.from({ length: RECORD_SNAPSHOTS_PAGE_LIMIT + 1 }, (_, index) =>
    snapshot(index + 1),
  )
  const app = recordApiTestApp(
    identity,
    { ...idleSubjectDeps(), ...idleRecordApiDeps() },
    {
      listSnapshots: async () => [...rows],
    },
  )
  const overCap = await app.request(`/v1/snapshots?limit=${RECORD_SNAPSHOTS_PAGE_LIMIT + 1}`)
  expect(overCap.status).toBe(400)
  expect(await overCap.json()).toEqual({
    error: `snapshot limit must be between 1 and ${RECORD_SNAPSHOTS_PAGE_LIMIT}; send a smaller limit`,
  })
  const legacy = await app.request('/v1/snapshots')
  expect(legacy.status).toBe(409)
  expect(await legacy.json()).toEqual({
    error: 'snapshot list exceeds the legacy response; upgrade the client to use paging',
  })
})

test('snapshot paging query uses orch_snapshot_latest_per_machine as record_actor', async () => {
  captured = []
  await database.exec(`
    SET ROLE record_actor;
    SELECT set_config('app.user_id','${userId}',false);
    SELECT set_config('app.space_id','${spaceId}',false);
    SET enable_seqscan=off;
  `)
  await listRecordSnapshots({
    url: fixtureUrl,
    userId,
    spaceId,
    limit: RECORD_SNAPSHOTS_PAGE_LIMIT,
    after: null,
  })
  const query = captured.find(({ statement }) => statement.includes('FROM orch_snapshot s'))
  expect(query, 'captured production snapshot list query').toBeDefined()
  const result = await database.query<{ 'QUERY PLAN': Array<{ Plan: ExplainNode }> }>(
    `EXPLAIN (COSTS OFF, FORMAT JSON) ${query!.statement}`,
    query!.parameters,
  )
  const nodes = (node: ExplainNode): ExplainNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)]
  expect(
    nodes(result.rows[0]!['QUERY PLAN'][0]!.Plan).some(
      (node) => node['Index Name'] === 'orch_snapshot_latest_per_machine',
    ),
    JSON.stringify(result.rows[0]),
  ).toBe(true)
})
