import { afterAll, beforeAll, expect, test } from 'bun:test'
import type { PGlite } from '@electric-sql/pglite'
import { createHostedRecordFixture, pgliteSql } from '../../test/fixtures/hosted-record.ts'
import { installRecordPool } from '../../test/fixtures/record-pool-injection.ts'
import { ENTRY_BYTES } from '../canon/canon-budget.ts'
import { getRecordDoc, upsertRecordDoc } from './record-docs.ts'

const url = 'postgres://record-user-canon-delivery.test/record'
const spaceId = '01990000-0000-7000-8000-000000002220'
const userId = '01990000-0000-7000-8000-000000002221'
let database: PGlite
let restorePool: () => void

beforeAll(async () => {
  database = await createHostedRecordFixture({ spaceId, userId })
  restorePool = installRecordPool(url, pgliteSql(database))
})

afterAll(async () => {
  restorePool?.()
  await database?.close()
})

test('hosted user canon accepts an entry at its canon budget and stores tier delivery', async () => {
  const written = await upsertRecordDoc({
    url,
    spaceId,
    userId,
    scope: 'canon',
    subject: null,
    owner: userId,
    slug: 'AGENTS.md',
    title: 'Personal instructions',
    body: 'x'.repeat(ENTRY_BYTES),
    delivery: 'demand',
    reason: 'prove hosted user canon delivery and budget',
    author: userId,
  })

  expect(await getRecordDoc({ url, spaceId, userId, id: written.id })).toMatchObject({
    body: 'x'.repeat(ENTRY_BYTES),
    delivery: 'inject',
  })
})
