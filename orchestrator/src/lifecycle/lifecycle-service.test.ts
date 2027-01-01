import { describe, expect, test } from 'bun:test'
import type {
  KeyedLifecycleChangeRecord,
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import type { LifecycleStage } from '../../../shared/lifecycle-stages.ts'
import { unpinnedFlow } from '../../test/fixtures/record-api-lifecycle.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { RecordApiRequestError } from '../record/record-api-client-response.ts'
import { lifecycleService } from './lifecycle-service.ts'

const change = (attempt: number): KeyedLifecycleChangeRecord => ({
  id: `01990000-0000-7000-8000-0000000290${attempt}`,
  projectId: '01990000-0000-7000-8000-000000029065',
  taskKey: 'DEV-2906',
  attempt,
  mode: 'default',
  number: null,
  kind: null,
  currentAt: null,
  currentStage: 'plan',
  outcome: null,
  ownerSession: null,
  ownerMachine: null,
  leaseUntil: null,
  epoch: attempt,
  createdAt: '2026-12-15T00:00:00.000Z',
  updatedAt: '2026-12-15T00:00:00.000Z',
})
const stageAttempt = (stage: LifecycleStage, attempt: number): LifecycleAttemptRecord => ({
  id: crypto.randomUUID(),
  changeId: change(2).id,
  stage,
  attempt,
  status: attempt === 1 ? 'failed' : 'running',
  epoch: 2,
  outputs: [],
  error: attempt === 1 ? 'old failure' : null,
  remedy: null,
  idempotencyKey: null,
  waitName: null,
  waitPayload: null,
  startedAt: null,
  endedAt: null,
  createdAt: '2026-12-15T00:00:00.000Z',
  updatedAt: '2026-12-15T00:00:00.000Z',
})

function client(changes: LifecycleChangeRecord[]): RecordLifecycleClient {
  return {
    convertLifecyclePlan: async () => ({ action: 'skip', reason: 'fixture' }),
    moveLifecycleFlow: async () => Promise.reject(new Error('unused')),
    listLifecycleObligations: async () => ({ items: [], nextCursor: null }),
    listLifecycleStepTexts: async () => ({ items: [], nextCursor: null }),
    openLifecycleFlow: async () => Promise.reject(new Error('unused')),
    assignLifecycleFlow: async () => Promise.reject(new Error('unused')),
    makeLifecycleFlowCurrent: async () => Promise.reject(new Error('unused')),
    closeLifecycleChange: async () => ({ kind: 'ok' }),
    openLifecycleChange: async () => change(1),
    listLifecycleFlows: async () => ({ items: [], nextCursor: null }),
    listLifecycleChanges: async () => ({ items: changes, nextCursor: null }),
    listLifecycleStageFailures: async () => [],
    getLifecycleChange: async () => ({ ...change(1), ...unpinnedFlow }),
    listLifecycleAttempts: async () => ({
      items: [stageAttempt('open', 1), stageAttempt('open', 2), stageAttempt('plan', 1)],
      nextCursor: null,
    }),
    listLifecycleResources: async () => ({ items: [], nextCursor: null }),
    listLifecycleClaims: async () => ({ items: [], nextCursor: null }),
    takeLifecycleLease: async () => ({ epoch: 1, leaseUntil: '2026-12-15T00:01:00.000Z' }),
    renewLifecycleLease: async () => ({ leaseUntil: '2026-12-15T00:01:00.000Z' }),
    releaseLifecycleLease: async () => ({ released: true }),
    writeLifecycleAttempt: async () => stageAttempt('open', 1),
    writeLifecycleResourceIntent: async () => Promise.reject(new Error('unused')),
    writeLifecycleResourceObservation: async () => Promise.reject(new Error('unused')),
    takeLifecycleClaim: async () => Promise.reject(new Error('unused')),
    clearLifecycleClaim: async () => Promise.reject(new Error('unused')),
  }
}

const destination = { destinationSpaceId: '01990000-0000-7000-8000-000000000001' }

const treeResource = (
  candidate: LifecycleChangeRecord,
  branch: string,
): LifecycleResourceRecord => ({
  id: `tree-${candidate.attempt}`,
  changeId: candidate.id,
  parentId: null,
  name: null,
  machine: 'machine',
  kind: 'tree',
  path: `/tree/${candidate.id}`,
  branch,
  desired: 'present',
  observed: 'present',
  observedAt: null,
  epoch: candidate.epoch,
  undo: null,
  createdAt: candidate.createdAt,
  updatedAt: candidate.updatedAt,
})

describe('lifecycleService.show', () => {
  test('selects the latest change and latest attempt for each stage', async () => {
    const result = await lifecycleService(client([change(1), change(2)])).show(
      { projectId: change(1).projectId, taskKey: 'DEV-2906', attempt: null },
      destination,
    )
    expect(result?.change.attempt).toBe(2)
    expect(result?.attempts.get('open')?.attempt).toBe(2)
    expect(result?.attempts.get('plan')?.attempt).toBe(1)
  })

  test('selects a requested change attempt', async () => {
    const result = await lifecycleService(client([change(1), change(2)])).show(
      { projectId: change(1).projectId, taskKey: 'DEV-2906', attempt: 1 },
      destination,
    )
    expect(result?.change.attempt).toBe(1)
  })

  test('returns no recorded change', async () => {
    const result = await lifecycleService(client([])).show(
      { projectId: change(1).projectId, taskKey: 'DEV-2906', attempt: null },
      destination,
    )
    expect(result).toBeNull()
  })

  test('selects the newest change from a later page', async () => {
    const fixture = client([])
    fixture.listLifecycleChanges = async (input) =>
      input.after
        ? { items: [change(2)], nextCursor: null }
        : { items: [change(1)], nextCursor: change(1).id }
    const result = await lifecycleService(fixture).show(
      { projectId: change(1).projectId, taskKey: 'DEV-2906', attempt: null },
      destination,
    )
    expect(result?.change.attempt).toBe(2)
  })

  test('selects the newest stage attempt from a later page', async () => {
    const fixture = client([change(2)])
    fixture.listLifecycleAttempts = async (input) =>
      input.after
        ? { items: [stageAttempt('open', 2)], nextCursor: null }
        : { items: [stageAttempt('open', 1)], nextCursor: 'after-open-1' }
    const result = await lifecycleService(fixture).show(
      { projectId: change(1).projectId, taskKey: 'DEV-2906', attempt: null },
      destination,
    )
    expect(result?.attempts.get('open')?.attempt).toBe(2)
  })
})

describe('lifecycleService.attempts', () => {
  test('reads every attempt page for retry numbering', async () => {
    const fixture = client([change(2)])
    fixture.listLifecycleAttempts = async (input) =>
      input.after
        ? { items: [stageAttempt('provision', 2)], nextCursor: null }
        : { items: [stageAttempt('provision', 1)], nextCursor: 'after-provision-1' }
    const attempts = await lifecycleService(fixture).attempts(
      { changeId: change(2).id },
      destination,
    )
    expect(attempts.map((attempt) => attempt.attempt)).toEqual([1, 2])
  })
})

describe('lifecycleService.listWithForwardFailures', () => {
  test('returns one bounded page and derives failures from each latest forward attempt', async () => {
    const fixture = client([change(2)])
    fixture.listLifecycleChanges = async () => ({ items: [change(2)], nextCursor: 'next-change' })
    fixture.listLifecycleAttempts = async () => ({
      items: [
        { ...stageAttempt('release', 1), error: 'old failure' },
        stageAttempt('release', 2),
        { ...stageAttempt('clean', 1), error: 'clean failed', remedy: 'retry clean' },
        stageAttempt('gate', 1),
      ],
      nextCursor: null,
    })

    const result = await lifecycleService(fixture).listWithForwardFailures(
      { projectId: change(2).projectId, failedAfterLand: true },
      destination,
    )

    expect(result.nextCursor).toBe('next-change')
    expect(result.items[0]?.failedForwardStages).toEqual([
      { stage: 'clean', error: 'clean failed', remedy: 'retry clean' },
    ])
  })
})

describe('lifecycleService.openOrReuse', () => {
  test('reads every tree resource page for each open change before selection', async () => {
    const closed = { ...change(2), outcome: 'done' as const }
    const fixture = client([change(1), closed])
    const recorded = treeResource(change(1), 'recorded-run-branch')
    const resourceReads: string[] = []
    fixture.listLifecycleResources = async (input) => {
      resourceReads.push(input.changeId)
      return input.after
        ? { items: [recorded], nextCursor: null }
        : { items: [], nextCursor: 'next-resource-page' }
    }

    await lifecycleService(fixture).openOrReuse(
      {
        projectId: change(1).projectId,
        taskKey: 'DEV-2906',
        mode: 'default',
        session: 'session',
        machine: 'machine',
        ttlSeconds: 900,
      },
      destination,
      (changes, recordedBranches) => {
        expect(changes).toHaveLength(2)
        expect(recordedBranches).toEqual(new Map([[change(1).id, 'recorded-run-branch']]))
        return change(1)
      },
    )

    expect(resourceReads).toEqual([change(1).id, change(1).id])
  })

  test('leases only the change accepted by the required reuse selection', async () => {
    const fixture = client([change(1), change(2)])
    const leased: string[] = []
    fixture.takeLifecycleLease = async (id) => {
      leased.push(id)
      return { epoch: 3, leaseUntil: '2026-12-15T00:01:00.000Z' }
    }

    const result = await lifecycleService(fixture).openOrReuse(
      {
        projectId: change(1).projectId,
        taskKey: 'DEV-2906',
        mode: 'default',
        session: 'session',
        machine: 'machine',
        ttlSeconds: 900,
      },
      destination,
      (changes) => changes.find((candidate) => candidate.attempt === 1) ?? null,
    )

    expect(result.attempt).toBe(1)
    expect(leased).toEqual([change(1).id])
  })

  test('opens and leases the next attempt when no change qualifies', async () => {
    const fixture = client([change(1)])
    const opened = change(2)
    fixture.openLifecycleChange = async () => opened
    const leased: string[] = []
    fixture.takeLifecycleLease = async (id) => {
      leased.push(id)
      return { epoch: 3, leaseUntil: '2026-12-15T00:01:00.000Z' }
    }

    const result = await lifecycleService(fixture).openOrReuse(
      {
        projectId: change(1).projectId,
        taskKey: 'DEV-2906',
        mode: 'default',
        session: 'session',
        machine: 'machine',
        ttlSeconds: 900,
      },
      destination,
      () => null,
    )

    expect(result.attempt).toBe(2)
    expect(leased).toEqual([opened.id])
  })
})

test('a fresh caller renews a lease already held by the same session without fencing a provisioner', async () => {
  const held = {
    ...change(1),
    ownerSession: 'session',
    ownerMachine: 'machine',
    epoch: 4,
    leaseUntil: new Date(Date.now() + 60_000).toISOString(),
  }
  const fixture = client([held])
  fixture.takeLifecycleLease = async () => ({ epoch: 5, leaseUntil: held.leaseUntil })
  fixture.renewLifecycleLease = async () => ({ leaseUntil: held.leaseUntil })
  const options = {
    projectId: held.projectId,
    taskKey: held.taskKey,
    mode: held.mode,
    session: 'session',
    machine: 'machine',
    ttlSeconds: 900,
    renewOwnedLease: true,
  }
  const result = await lifecycleService(fixture).openOrReuse(options, destination, () => held)
  expect(result.epoch).toBe(4)
})

test('an owned lease renewal recovers once at the current epoch', async () => {
  const held = {
    ...change(1),
    ownerSession: 'session',
    ownerMachine: 'machine',
    epoch: 4,
    leaseUntil: new Date(Date.now() + 60_000).toISOString(),
  }
  const fixture = client([held])
  fixture.takeLifecycleLease = async () => ({ epoch: 5, leaseUntil: held.leaseUntil })
  const epochs: number[] = []
  fixture.getLifecycleChange = async () => ({ ...held, ...unpinnedFlow, epoch: 5 })
  fixture.renewLifecycleLease = async (_id, input) => {
    epochs.push(input.epoch)
    if (input.epoch === 4) throw new RecordApiRequestError('lease fenced', 'refused', 409)
    return { leaseUntil: held.leaseUntil }
  }
  const options = {
    projectId: held.projectId,
    taskKey: held.taskKey,
    mode: held.mode,
    session: 'session',
    machine: 'machine',
    ttlSeconds: 900,
    renewOwnedLease: true,
  }
  const result = await lifecycleService(fixture).openOrReuse(options, destination, () => held)
  expect(result.epoch).toBe(5)
  expect(epochs).toEqual([4, 5])
})

test('fresh concurrent opens recover the next change after a masked unique violation', async () => {
  const fixture = client([])
  const rows: LifecycleChangeRecord[] = []
  const together = Promise.withResolvers<void>()
  let calls = 0
  fixture.listLifecycleChanges = async () => ({ items: [...rows], nextCursor: null })
  fixture.openLifecycleChange = async () => {
    calls += 1
    if (calls <= 2) {
      if (calls === 2) together.resolve()
      await together.promise
      if (rows.length)
        throw new RecordApiRequestError('record API 500: Internal Server Error', 'server', 500)
    }
    const opened = change(rows.length + 1)
    rows.push(opened)
    return opened
  }
  const service = lifecycleService(fixture)
  const options = {
    projectId: change(1).projectId,
    taskKey: change(1).taskKey,
    mode: 'default',
    session: 'session',
    machine: 'machine',
    ttlSeconds: 900,
    renewOwnedLease: true,
  }
  const results = await Promise.all([
    service.openOrReuse(options, destination, () => null),
    service.openOrReuse(options, destination, () => null),
  ])
  expect(results.map((row) => row.attempt).sort()).toEqual([1, 2])
})
