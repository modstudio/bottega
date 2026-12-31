import { expect, test } from 'bun:test'
import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import { closeFinishedChange } from './change-close.ts'
import type { ChangeCloseFacts } from './change-close-decision.ts'

const now = Date.parse('2026-12-29T00:00:00Z')
const initial = {
  id: 'change',
  outcome: null,
  ownerSession: null,
  epoch: 1,
  leaseUntil: null,
} as LifecycleChangeRecord
const leased = {
  ...initial,
  ownerSession: 'caller',
  epoch: 2,
  leaseUntil: new Date(now + 1000).toISOString(),
}
const facts: ChangeCloseFacts = {
  change: initial,
  session: 'caller',
  machine: 'local',
  now,
  attempts: new Map(),
  flowAttempts: [],
  resources: [],
  liveRuns: [],
  openCursors: [],
  taskCategory: 'done',
  branch: null,
  disposed: false,
}

test('new evidence under the lease keeps the change and releases the acquired lease', async () => {
  let change = initial
  const result = await closeFinishedChange(
    {
      read: async () => ({ ...facts, change, liveRuns: change === leased ? ['#73'] : [] }),
      take: async () => {
        change = leased
        return leased
      },
      release: async (session, epoch) => {
        if (session === change.ownerSession && epoch === change.epoch) change = initial
      },
      close: async () => {
        throw new Error('closed while run #73 was live')
      },
    },
    false,
  )
  expect(result).toEqual({ kind: 'keep', reason: 'live run #73' })
  expect(change.ownerSession).toBeNull()
})

test('a dry run reads the decision without changing lease or outcome', async () => {
  const unexpectedWrite = async () => {
    throw new Error('dry run attempted a write')
  }
  expect(
    await closeFinishedChange(
      {
        read: async () => facts,
        take: unexpectedWrite,
        release: unexpectedWrite,
        close: unexpectedWrite,
      },
      true,
    ),
  ).toEqual({ kind: 'close', outcome: 'done', reason: 'task is done' })
})

test('a current lease is reused and the outcome is written at its epoch', async () => {
  let change: LifecycleChangeRecord = leased
  const unexpectedLease = async () => {
    throw new Error('closure touched a lease it did not take')
  }
  await closeFinishedChange(
    {
      read: async () => ({ ...facts, change }),
      take: unexpectedLease,
      release: unexpectedLease,
      close: async (write) => {
        if (write.epoch === change.epoch && write.session === change.ownerSession)
          change = { ...change, outcome: write.outcome, ownerSession: null }
      },
    },
    false,
  )
  expect(change.outcome).toBe('done')
  expect(change.ownerSession).toBeNull()
})
