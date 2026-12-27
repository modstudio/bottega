import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { RecordApiRequestError } from '../record/record-api-client-response.ts'
import type { SelectableCursorRow } from './workflow-cursor-selection.ts'
import { renewBoundCursorLease } from './workflow-lease-renewal.ts'

const destination = { destinationSpaceId: crypto.randomUUID() }
const change: LifecycleChangeRecord = {
  id: crypto.randomUUID(),
  projectId: crypto.randomUUID(),
  taskKey: 'DEV-3011',
  attempt: 1,
  mode: 'default',
  currentStage: 'plan',
  outcome: null,
  ownerSession: 'session',
  ownerMachine: 'machine',
  leaseUntil: '2026-12-27T04:00:00.000Z',
  epoch: 7,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
}

const row = (args: Record<string, string>) =>
  ({
    id: 17,
    project: 'fixture',
    workflow_key: 'DEV-3011',
    args: JSON.stringify(args),
  }) as SelectableCursorRow

function client(
  renew: RecordLifecycleClient['renewLifecycleLease'],
  current: LifecycleChangeRecord = change,
): RecordLifecycleClient {
  return {
    getLifecycleChange: async () => current,
    renewLifecycleLease: renew,
  } as unknown as RecordLifecycleClient
}

test('bound workflow commands renew with the stored change epoch', async () => {
  const calls: unknown[] = []
  await renewBoundCursorLease({
    row: row({ change: change.id }),
    session: 'session',
    database: {} as Database,
    destination,
    lifecycle: client(async (_id, input) => {
      calls.push(input)
      return { leaseUntil: '2026-12-27T04:15:00.000Z' }
    }),
  })
  expect(calls).toEqual([{ session: 'session', epoch: 7, ttlSeconds: 900 }])
})

test('a refused renewal names change resume as the remedy', async () => {
  await expect(
    renewBoundCursorLease({
      row: row({ change: change.id }),
      session: 'session',
      database: {} as Database,
      destination,
      lifecycle: client(async () => {
        throw new RecordApiRequestError('fenced', 'refused', 409, 'lifecycle_write_fenced')
      }),
    }),
  ).rejects.toThrow(`${PLATFORM_SLUG} change resume DEV-3011`)
})

test('an unbound cursor makes no lifecycle call', async () => {
  let called = false
  await renewBoundCursorLease({
    row: row({ key: 'DEV-3011' }),
    session: 'session',
    database: {} as Database,
    destination,
    lifecycle: client(async () => {
      called = true
      return { leaseUntil: '' }
    }),
  })
  expect(called).toBe(false)
})
