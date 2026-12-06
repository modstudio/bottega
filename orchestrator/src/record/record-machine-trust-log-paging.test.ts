import { afterAll, beforeAll, expect, test } from 'bun:test'
import type { PGlite } from '@electric-sql/pglite'
import { ed25519 } from '@noble/curves/ed25519.js'
import type { SQL } from 'bun'
import { configClient } from '../../../shared/config-client.ts'
import { MACHINE_TRUST_LOG_PAGE_LIMIT } from '../../../shared/record-paging-contract.ts'
import { signTrustLogEntry, trustLogEntryHash, verifyTrustLog } from '../../../shared/trust-log.ts'
import { createHostedRecordFixture, pgliteSql } from '../../test/fixtures/hosted-record.ts'
import { idleRecordApiDeps, idleSubjectDeps } from '../../test/fixtures/record-api.ts'
import { recordApiTestApp } from '../../test/fixtures/record-api-app.ts'
import { installRecordPool } from '../../test/fixtures/record-pool-injection.ts'
import type { RecordIdentity } from './record-auth.ts'
import { readMachineTrustLog } from './record-machine-trust-log.ts'

const spaceId = '01990000-0000-7000-8000-000000027411'
const userId = '01990000-0000-7000-8000-000000027412'
const fixtureUrl = 'postgres://machine-trust-log-paging.test/record'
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
          parameters: [...(result.parameters as Iterable<unknown>)],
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
  user: { id: userId, email: 'trust-log-paging@example.test' },
  activeSpaceId: spaceId,
  personalSpaceId: spaceId,
  memberships: [
    {
      space_id: spaceId,
      name: 'Trust log paging',
      slug: 'trust-log-paging',
      role: 'owner',
      permission: 'write',
    },
  ],
}

function trustEntries(brokenBoundary = false): Uint8Array[] {
  const privateKey = new Uint8Array(32).fill(7)
  const signingPublicKey = ed25519.getPublicKey(privateKey)
  const first = {
    keyId: 'first-key',
    publicKey: new Uint8Array(32).fill(8),
    signingPublicKey,
    label: 'first',
  }
  const entries: Uint8Array[] = [
    signTrustLogEntry(
      {
        prev: null,
        space: spaceId,
        body: {
          kind: 'genesis',
          first,
          recoveryPublicKey: ed25519.getPublicKey(new Uint8Array(32).fill(9)),
        },
        signer: signingPublicKey,
        at: 1,
      },
      privateKey,
    ),
  ]
  for (let index = 1; index < MACHINE_TRUST_LOG_PAGE_LIMIT * 2 + 1; index++) {
    const previous =
      brokenBoundary && index === MACHINE_TRUST_LOG_PAGE_LIMIT
        ? new Uint8Array(32)
        : trustLogEntryHash(entries[index - 1]!)
    const keyNumber = Math.ceil(index / 2)
    entries.push(
      signTrustLogEntry(
        {
          prev: previous,
          space: spaceId,
          body:
            index % 2 === 1
              ? {
                  kind: 'add',
                  keyId: `page-key-${keyNumber}`,
                  publicKey: new Uint8Array(32).fill((keyNumber % 200) + 20),
                  signingPublicKey: ed25519.getPublicKey(
                    new Uint8Array(32).fill((keyNumber % 200) + 20),
                  ),
                  label: `page-key-${keyNumber}`,
                }
              : { kind: 'remove', keyId: `page-key-${keyNumber}` },
          signer: signingPublicKey,
          at: index + 1,
        },
        privateKey,
      ),
    )
  }
  return entries
}

function trustTransport(entries: Uint8Array[], paths: string[]) {
  return async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    paths.push(`${url.pathname}${url.search}`)
    const after = url.searchParams.get('after')
    const start = after === null ? 0 : Number(after) + 1
    const page = entries.slice(start, start + MACHINE_TRUST_LOG_PAGE_LIMIT)
    const nextCursor = start + page.length < entries.length ? start + page.length - 1 : null
    return Response.json({
      entries: page.map((entry) => Buffer.from(entry).toString('base64url')),
      nextCursor,
    })
  }
}

beforeAll(async () => {
  database = await createHostedRecordFixture({ spaceId, userId })
  restorePool = installRecordPool(fixtureUrl, capturingSql(pgliteSql(database)))
})

afterAll(async () => {
  restorePool?.()
  await database.close()
})

test('trust-log client collects 2x cap plus one rows and verifies across page boundaries', async () => {
  const entries = trustEntries()
  const paths: string[] = []
  const client = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.example.test' },
    trustTransport(entries, paths),
    'token',
  )
  const collected = await client.readTrustLog({ destinationSpaceId: spaceId })
  expect(collected).toEqual(entries)
  expect(paths).toHaveLength(3)
  expect(paths[0]).toBe('/v1/config/trust-log?limit=100')
  expect(paths[1]).toContain('after=99')
  expect(paths[2]).toContain('after=199')
})

test('verification refuses a broken hash link at a trust-log page boundary', async () => {
  const entries = trustEntries(true)
  const client = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.example.test' },
    trustTransport(entries, []),
    'token',
  )
  const collected = await client.readTrustLog({ destinationSpaceId: spaceId })
  expect(() => verifyTrustLog(collected, { spaceId })).toThrow(
    `index ${MACHINE_TRUST_LOG_PAGE_LIMIT} violates the previous hash rule`,
  )
})

test('trust-log route emits and follows its production cursor across two database pages', async () => {
  for (let seq = 0; seq <= MACHINE_TRUST_LOG_PAGE_LIMIT; seq++) {
    const hash = new Uint8Array(32)
    hash[30] = Math.floor(seq / 256)
    hash[31] = seq % 256
    const previous =
      seq === 0
        ? null
        : (() => {
            const value = new Uint8Array(32)
            value[30] = Math.floor((seq - 1) / 256)
            value[31] = (seq - 1) % 256
            return value
          })()
    await database.query(
      `INSERT INTO machine_trust_log (id,space_id,seq,hash,prev_hash,entry,created_at)
       VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,now())`,
      [
        `02990000-0000-7000-8000-${String(seq + 1).padStart(12, '0')}`,
        spaceId,
        seq,
        hash,
        previous,
        new Uint8Array([seq % 256]),
      ],
    )
  }
  const app = recordApiTestApp(
    identity,
    { ...idleSubjectDeps(), ...idleRecordApiDeps() },
    {
      readMachineTrustLog: (input: Parameters<typeof readMachineTrustLog>[0]) =>
        readMachineTrustLog({ ...input, url: fixtureUrl }),
    },
  )
  const firstResponse = await app.request(
    `/v1/config/trust-log?limit=${MACHINE_TRUST_LOG_PAGE_LIMIT}`,
  )
  expect(firstResponse.status).toBe(200)
  const first = (await firstResponse.json()) as {
    entries: string[]
    nextCursor: number | null
  }
  expect(first.entries).toHaveLength(MACHINE_TRUST_LOG_PAGE_LIMIT)
  expect(first.nextCursor).toBe(99)
  const secondResponse = await app.request(
    `/v1/config/trust-log?limit=${MACHINE_TRUST_LOG_PAGE_LIMIT}&after=${first.nextCursor}`,
  )
  expect(secondResponse.status).toBe(200)
  const second = (await secondResponse.json()) as {
    entries: string[]
    nextCursor: number | null
  }
  expect(second.entries).toHaveLength(1)
  expect(second.nextCursor).toBeNull()
})

test('trust-log route refuses an over-cap limit and a truncated legacy request with remedies', async () => {
  const app = recordApiTestApp(
    identity,
    { ...idleSubjectDeps(), ...idleRecordApiDeps() },
    {
      readMachineTrustLog: async () => ({ entries: [], nextCursor: 99 }),
    },
  )
  const overCap = await app.request(
    `/v1/config/trust-log?limit=${MACHINE_TRUST_LOG_PAGE_LIMIT + 1}`,
  )
  expect(overCap.status).toBe(400)
  expect(await overCap.json()).toEqual({
    error: `trust log limit must be between 1 and ${MACHINE_TRUST_LOG_PAGE_LIMIT}; send a smaller limit`,
  })
  const malformedAfter = await app.request('/v1/config/trust-log?limit=1&after=not-a-number')
  expect(malformedAfter.status).toBe(400)
  expect(await malformedAfter.json()).toEqual({
    error: 'trust log after is invalid; correct after and retry',
  })
  const legacy = await app.request('/v1/config/trust-log')
  expect(legacy.status).toBe(409)
  expect(await legacy.json()).toEqual({
    error: 'trust log exceeds the legacy response; upgrade the client to use paging',
  })
})

test('trust-log paging query uses machine_trust_log_space_seq_unique as record_actor', async () => {
  captured = []
  await database.exec(`
    SET ROLE record_actor;
    SELECT set_config('app.user_id','${userId}',false);
    SELECT set_config('app.space_id','${spaceId}',false);
    SET enable_seqscan=off;
  `)
  await readMachineTrustLog({
    url: fixtureUrl,
    userId,
    spaceId,
    limit: MACHINE_TRUST_LOG_PAGE_LIMIT,
    after: 0,
  })
  const query = captured.find(({ statement }) => statement.includes('FROM machine_trust_log'))
  expect(query, 'captured production trust-log list query').toBeDefined()
  const result = await database.query<{ 'QUERY PLAN': Array<{ Plan: ExplainNode }> }>(
    `EXPLAIN (COSTS OFF, FORMAT JSON) ${query!.statement}`,
    query!.parameters,
  )
  const nodes = (node: ExplainNode): ExplainNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)]
  expect(
    nodes(result.rows[0]!['QUERY PLAN'][0]!.Plan).some(
      (node) => node['Index Name'] === 'machine_trust_log_space_seq_unique',
    ),
    JSON.stringify(result.rows[0]),
  ).toBe(true)
})
