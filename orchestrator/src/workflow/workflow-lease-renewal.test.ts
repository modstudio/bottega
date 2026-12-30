import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  KeyedLifecycleChangeRecord,
  LifecycleChangeRecord,
} from '../../../shared/lifecycle-contract.ts'
import { renderRefusalLine } from '../../../shared/refusal.ts'
import { lifecycleLeaseHeldRefusal } from '../lifecycle/lifecycle-lease-refusal.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { LifecycleLeaseHeldError } from '../record/record-api-client-lifecycle.ts'
import { RecordApiRequestError } from '../record/record-api-client-response.ts'
import type { SelectableCursorRow } from './workflow-cursor-selection.ts'
import { renewBoundCursorLease } from './workflow-lease-renewal.ts'

const destination = { destinationSpaceId: crypto.randomUUID() }
const change: KeyedLifecycleChangeRecord = {
  id: crypto.randomUUID(),
  projectId: crypto.randomUUID(),
  taskKey: 'DEV-3011',
  attempt: 1,
  mode: 'default',
  number: null,
  kind: null,
  currentAt: null,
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
  take: RecordLifecycleClient['takeLifecycleLease'] = async () => ({
    epoch: current.epoch + 1,
    leaseUntil: new Date(Date.now() + 900_000).toISOString(),
  }),
): RecordLifecycleClient {
  return {
    getLifecycleChange: async () => current,
    renewLifecycleLease: renew,
    takeLifecycleLease: take,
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

const unkeyed = { ...change, taskKey: null, number: 7, currentStage: 'explore' } as const

test('an unkeyed bound change is renewed by id', async () => {
  const calls: unknown[] = []
  await renewBoundCursorLease({
    row: row({ change: unkeyed.id }),
    session: 'session',
    database: {} as Database,
    destination,
    lifecycle: client(async (id, input) => {
      calls.push({ id, ...input })
      return { leaseUntil: '2026-12-27T04:15:00.000Z' }
    }, unkeyed),
  })
  expect(calls).toEqual([{ id: unkeyed.id, session: 'session', epoch: 7, ttlSeconds: 900 }])
})

test.each([false, true])(
  'fenced unkeyed renewal handles foreign lease state (live=%s)',
  async (live) => {
    const retakes: unknown[] = []
    const notices: string[] = []
    await renewBoundCursorLease({
      row: row({ change: unkeyed.id }),
      session: 'session',
      machine: 'machine',
      database: {} as Database,
      destination,
      heldNotice: (line) => notices.push(line),
      lifecycle: client(
        async () => {
          throw new RecordApiRequestError('fenced', 'refused', 409, 'lifecycle_write_fenced')
        },
        {
          ...unkeyed,
          ownerSession: 'foreign',
          leaseUntil: new Date(Date.now() + (live ? 60_000 : -60_000)).toISOString(),
        },
        async (id, input) => {
          retakes.push({ id, ...input })
          return { epoch: 8, leaseUntil: new Date(Date.now() + 900_000).toISOString() }
        },
      ),
    })
    expect(retakes).toEqual(
      live ? [] : [{ id: unkeyed.id, session: 'session', machine: 'machine', ttlSeconds: 900 }],
    )
    expect(notices).toEqual(
      live ? [expect.stringContaining('flow 7 is held by session foreign')] : [],
    )
  },
)

test('an unexpectedly fenced retake names change resume as the remedy', async () => {
  await expect(
    renewBoundCursorLease({
      row: row({ change: change.id }),
      session: 'session',
      database: {} as Database,
      destination,
      machine: 'machine',
      lifecycle: client(
        async () => {
          throw new RecordApiRequestError('fenced', 'refused', 409, 'lifecycle_write_fenced')
        },
        change,
        async () => {
          throw new RecordApiRequestError('fenced', 'refused', 409, 'lifecycle_write_fenced')
        },
      ),
    }),
  ).rejects.toThrow(`${PLATFORM_SLUG} change resume DEV-3011`)
})

test.each([
  ['this session', 'session'],
  ['another session', 'prior-session'],
] as const)(
  'an expired lease owned by %s is retaken and the command proceeds',
  async (_label, owner) => {
    const calls: unknown[] = []
    let proceeded = false
    await renewBoundCursorLease({
      row: row({ change: change.id }),
      session: 'session',
      machine: 'machine',
      database: {} as Database,
      destination,
      lifecycle: client(
        async () => {
          throw new RecordApiRequestError('fenced', 'refused', 409, 'lifecycle_write_fenced')
        },
        { ...change, ownerSession: owner, leaseUntil: new Date(Date.now() - 60_000).toISOString() },
        async (_id, input) => {
          calls.push(input)
          return {
            epoch: change.epoch + 1,
            leaseUntil: new Date(Date.now() + 900_000).toISOString(),
          }
        },
      ),
    })
    proceeded = true

    expect(proceeded).toBe(true)
    expect(calls).toEqual([{ session: 'session', machine: 'machine', ttlSeconds: 900 }])
  },
)

test('a live foreign lease refuses a targeted command with change.lease-held', async () => {
  const leaseUntil = new Date(Date.now() + 60_000).toISOString()
  await expect(
    renewBoundCursorLease({
      row: row({ change: change.id }),
      session: 'session',
      machine: 'machine',
      database: {} as Database,
      destination,
      lifecycle: client(
        async () => {
          throw new RecordApiRequestError('fenced', 'refused', 409, 'lifecycle_write_fenced')
        },
        { ...change, ownerSession: 'foreign-session', leaseUntil },
      ),
    }),
  ).rejects.toMatchObject({ refusalDetail: { code: 'change.lease-held' } })
})

test('exec-style renewal notices a foreign-held cursor and allows the command to run', async () => {
  const notices: string[] = []
  let ran = false
  const leaseUntil = new Date(Date.now() + 60_000).toISOString()
  await renewBoundCursorLease({
    row: row({ change: change.id }),
    session: 'session',
    machine: 'machine',
    database: {} as Database,
    destination,
    heldNotice: (line) => notices.push(line),
    lifecycle: client(
      async () => {
        throw new RecordApiRequestError('fenced', 'refused', 409, 'lifecycle_write_fenced')
      },
      { ...change, ownerSession: 'foreign-session', leaseUntil },
      async () => {
        throw new LifecycleLeaseHeldError('foreign-session', leaseUntil)
      },
    ),
  })
  ran = true

  expect(ran).toBe(true)
  expect(notices).toEqual([
    renderRefusalLine(
      lifecycleLeaseHeldRefusal(
        'DEV-3011',
        new LifecycleLeaseHeldError('foreign-session', leaseUntil),
      ).refusalDetail,
    ),
  ])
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
