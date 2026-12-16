import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleChangeRecord,
  LifecycleClaimRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { type ReconcilerPorts, reconcileChangeTrees } from './reconciler.ts'

const change: LifecycleChangeRecord = {
  id: 'change',
  projectId: 'project',
  taskKey: 'DEV-2909',
  attempt: 1,
  mode: 'default',
  currentStage: null,
  outcome: null,
  ownerSession: null,
  ownerMachine: null,
  leaseUntil: null,
  epoch: 2,
  createdAt: '2026-12-16T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
}
const tree: LifecycleResourceRecord = {
  id: 'tree',
  changeId: change.id,
  parentId: null,
  machine: 'machine',
  kind: 'tree',
  path: '/tmp/tree',
  branch: 'branch',
  desired: 'released',
  observed: 'present',
  observedAt: null,
  epoch: 2,
  undo: null,
  createdAt: change.createdAt,
  updatedAt: change.updatedAt,
}

test('an empty reconciler pass records its bounded timing', async () => {
  let measured: { durationMs: number; cwdScanMs: number } | null = null
  const result = await reconcileChangeTrees({
    machine: 'machine',
    ports: {
      listTrees: async () => [],
      listClaims: async () => [],
      attemptAlive: async () => false,
      clearClaim: async () => {},
      observe: async () => {
        throw new Error('empty pass must not observe')
      },
      teardown: async () => {
        throw new Error('empty pass must not tear down')
      },
      recordMeasure: (value) => {
        measured = value
      },
    },
  })
  expect(result.outcomes).toEqual({})
  expect(result.cwdScanMs).toBe(0)
  expect(measured).toMatchObject({ cwdScanMs: 0 })
})
const claim: LifecycleClaimRecord = {
  id: 'claim',
  resourceId: tree.id,
  holderKind: 'attempt',
  holderId: 'run',
  machine: 'machine',
  liveUntil: null,
  createdAt: change.createdAt,
  clearedAt: null,
}

test('reconciler clears dead attempt claims and tears down the now-unclaimed tree', async () => {
  const events: string[] = []
  let measure: unknown
  const ports: ReconcilerPorts = {
    listTrees: async () => [{ change, tree }],
    listClaims: async () => [claim],
    attemptAlive: async () => false,
    clearClaim: async () => {
      events.push('clear')
    },
    observe: async () => ({
      present: true,
      lockReason: `${PLATFORM_SLUG} change e2`,
      dirty: [],
      landed: true,
      unpushed: 0,
      cwdScanMs: 7,
      processIds: [],
    }),
    teardown: async () => {
      events.push('teardown')
      return { kind: 'released' }
    },
    recordMeasure: (value) => {
      measure = value
    },
  }
  const result = await reconcileChangeTrees({ machine: 'machine', ports })
  expect(events).toEqual(['clear', 'teardown'])
  expect(result).toMatchObject({ cwdScanMs: 7, outcomes: { released: 1 } })
  expect(measure).toEqual(result)
})

test('a cwd process is a live claim for this pass and prevents teardown', async () => {
  let teardown = false
  const ports: ReconcilerPorts = {
    listTrees: async () => [{ change, tree }],
    listClaims: async () => [],
    attemptAlive: async () => false,
    clearClaim: async () => {},
    observe: async () => ({
      present: true,
      lockReason: `${PLATFORM_SLUG} change e2`,
      dirty: [],
      landed: true,
      unpushed: 0,
      cwdScanMs: 4,
      processIds: ['42'],
    }),
    teardown: async () => {
      teardown = true
      return { kind: 'released' }
    },
    recordMeasure: () => {},
  }
  const result = await reconcileChangeTrees({ machine: 'machine', ports })
  expect(teardown).toBe(false)
  expect(result.outcomes).toEqual({ keep: 1 })
})
