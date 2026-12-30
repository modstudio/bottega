import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleChangeRecord,
  LifecycleClaimRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { acquireRunLease } from '../run/run-lease.ts'
import { formatReconcilePass, type ReconcilerPorts, reconcileChangeTrees } from './reconciler.ts'
import { liveClaimsForTree } from './tree-liveness.ts'

const change: LifecycleChangeRecord & { taskKey: string } = {
  id: 'change',
  projectId: 'project',
  taskKey: 'DEV-2909',
  attempt: 1,
  mode: 'default',
  number: null,
  kind: null,
  currentAt: null,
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
  name: null,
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
      runTreeHolders: () => [],
      listTrees: async () => [],
      listClaims: async () => [],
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
    runTreeHolders: () => [],
    listTrees: async () => [{ change, tree }],
    listClaims: async () => [claim],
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

test('two dead lifecycle run claims are cleared before one idempotent change-tree teardown', async () => {
  const cleared: string[] = []
  let teardowns = 0
  const claims = ['run-hook', 'run-landing'].map((holderId) => ({
    id: `claim-${holderId}`,
    resourceId: tree.id,
    holderKind: 'attempt' as const,
    holderId,
    machine: 'machine',
    liveUntil: null,
    clearedAt: null,
    createdAt: '2026-12-16T00:00:00.000Z',
  }))
  const ports: ReconcilerPorts = {
    runTreeHolders: () => [],
    listTrees: async () => [{ change, tree }],
    listClaims: async () => claims,
    clearClaim: async (claim) => {
      cleared.push(claim.id)
    },
    observe: async () => ({
      present: false,
      lockReason: null,
      dirty: [],
      landed: true,
      unpushed: 0,
      cwdScanMs: 0,
      processIds: [],
    }),
    teardown: async () => {
      teardowns += 1
      return { kind: 'released' }
    },
    recordMeasure: () => {},
  }
  await reconcileChangeTrees({ machine: 'machine', ports })
  expect(cleared).toEqual(['claim-run-hook', 'claim-run-landing'])
  expect(teardowns).toBe(1)
})

test('a cwd process is a live claim for this pass and prevents teardown', async () => {
  let teardown = false
  const ports: ReconcilerPorts = {
    runTreeHolders: () => [],
    listTrees: async () => [{ change, tree }],
    listClaims: async () => [],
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

test('#2901 a process inside the tree keeps it and a later pass releases it', async () => {
  let processInside = true
  let teardowns = 0
  const ports: ReconcilerPorts = {
    runTreeHolders: () => [],
    listTrees: async () => [{ change, tree }],
    listClaims: async () => [],
    clearClaim: async () => {},
    observe: async () => ({
      present: true,
      lockReason: `${PLATFORM_SLUG} change e1`,
      dirty: [],
      landed: true,
      unpushed: 0,
      cwdScanMs: 0,
      processIds: processInside ? ['42'] : [],
    }),
    teardown: async () => {
      teardowns += 1
      return { kind: 'released' }
    },
    recordMeasure: () => {},
  }
  const kept = await reconcileChangeTrees({ machine: 'machine', ports })
  expect(kept.reports[0]).toMatchObject({
    kind: 'keep',
    reason: expect.stringContaining('process 42'),
  })
  expect(teardowns).toBe(0)
  processInside = false
  const released = await reconcileChangeTrees({ machine: 'machine', ports })
  expect(released.outcomes).toEqual({ released: 1 })
  expect(teardowns).toBe(1)
})

test('C1 run-close never tears down while an attempt claim is live', async () => {
  let teardown = false
  const liveRunId = addRun({ agent: 'codex', job: 'implement', status: 'running' })
  const liveClaim = { ...claim, holderId: liveRunId }
  const lease = acquireRunLease(liveRunId)
  try {
    const result = await reconcileChangeTrees({
      machine: 'machine',
      ports: {
        runTreeHolders: () => [],
        listTrees: async () => [{ change, tree }],
        listClaims: async () => [liveClaim],
        clearClaim: async () => {},
        observe: async (row) => ({
          present: true,
          lockReason: `${PLATFORM_SLUG} ${row.change.id} e2`,
          dirty: [],
          landed: true,
          unpushed: 0,
          cwdScanMs: 0,
          processIds: [],
        }),
        teardown: async () => {
          teardown = true
          return { kind: 'released' }
        },
        recordMeasure: () => {},
      },
    })
    expect(result.outcomes).toEqual({ keep: 1 })
    expect(teardown).toBe(false)
  } finally {
    lease.release()
  }
})

test('an open cursor and terminal owner run do not deadlock a change-tree release', async () => {
  const openCursor = { changeId: change.id, number: 42 }
  const cleared: string[] = []
  let tornDown = false
  const result = await reconcileChangeTrees({
    machine: 'machine',
    ports: {
      runTreeHolders: () => [],
      listTrees: async () => [{ change, tree }],
      listClaims: async () => [{ ...claim, holderId: 'terminal-run-with-no-lease' }],
      clearClaim: async (dead) => {
        cleared.push(dead.holderId)
      },
      observe: async (row) => ({
        present: true,
        lockReason: `${PLATFORM_SLUG} ${row.change.id} e2`,
        dirty: [],
        landed: true,
        unpushed: 0,
        cwdScanMs: 0,
        processIds: [],
      }),
      teardown: async () => {
        tornDown = true
        return { kind: 'released' }
      },
      recordMeasure: () => {},
    },
  })
  expect(openCursor).toEqual({ changeId: change.id, number: 42 })
  expect(cleared).toEqual(['terminal-run-with-no-lease'])
  expect(tornDown).toBeTrue()
  expect(result.outcomes).toEqual({ released: 1 })
})

test('one throwing teardown is reported as stop and the pass continues to the next row', async () => {
  const second = {
    change: { ...change, id: 'change-2', taskKey: 'DEV-2910' },
    tree: { ...tree, id: 'tree-2', changeId: 'change-2' },
  }
  const tornDown: string[] = []
  const result = await reconcileChangeTrees({
    machine: 'machine',
    ports: {
      runTreeHolders: () => [],
      listTrees: async () => [{ change, tree }, second],
      listClaims: async () => [],
      clearClaim: async () => {},
      observe: async (row) => ({
        present: true,
        lockReason: `${PLATFORM_SLUG} ${row.change.id} e2`,
        dirty: [],
        landed: true,
        unpushed: 0,
        cwdScanMs: 0,
        processIds: [],
      }),
      teardown: async (row) => {
        if (row.change.id === change.id) throw new Error('injected teardown failure')
        tornDown.push(row.change.id)
        return { kind: 'released' }
      },
      recordMeasure: () => {},
    },
  })
  expect(result.outcomes).toEqual({ stop: 1, released: 1 })
  expect(result.reports[0]).toMatchObject({
    changeKey: 'DEV-2909',
    kind: 'stop',
    reason: 'injected teardown failure',
    remedy: `${PLATFORM_SLUG} change reconcile DEV-2909`,
  })
  expect(tornDown).toEqual(['change-2'])
})

test('prepare-cache maintenance does not displace the selected tree report', async () => {
  const maintenance = [
    { project: 'project', kind: 'prepare-reclaim', reason: 'removed stale in 1.0ms' },
  ]
  const result = await reconcileChangeTrees({
    machine: 'machine',
    maintenance,
    ports: {
      runTreeHolders: () => [],
      listTrees: async () => [{ change, tree }],
      listClaims: async () => [],
      clearClaim: async () => {},
      observe: async () => ({
        present: true,
        lockReason: `${PLATFORM_SLUG} ${change.id} e2`,
        dirty: [],
        landed: true,
        unpushed: 0,
        cwdScanMs: 0,
        processIds: [],
      }),
      teardown: async () => ({ kind: 'released' }),
      recordMeasure: () => {},
    },
  })
  expect(result.reports[0]).toMatchObject({ changeKey: change.taskKey, kind: 'released' })
  expect(result.maintenance).toEqual(maintenance)
})

test('reconcile presentation prints every report and a summary', () => {
  expect(
    formatReconcilePass({
      durationMs: 12.25,
      cwdScanMs: 2,
      outcomes: { keep: 1, stop: 1 },
      maintenance: [
        { project: 'project', kind: 'prepare-reclaim', reason: 'removed stale in 1.0ms' },
      ],
      reports: [
        { changeId: 'one', changeKey: 'DEV-1', kind: 'keep', reason: 'live claim' },
        {
          changeId: 'two',
          changeKey: 'DEV-2',
          kind: 'stop',
          reason: 'failed',
          remedy: `${PLATFORM_SLUG} change reconcile DEV-2`,
        },
      ],
    }),
  ).toEqual([
    'DEV-1 keep: live claim',
    `DEV-2 stop: failed; ${PLATFORM_SLUG} change reconcile DEV-2`,
    'project prepare-reclaim: removed stale in 1.0ms',
    'change reconcile: keep=1 stop=1 (12.3ms)',
  ])
})

test('one liveness helper excludes self and reports live attempts and observed processes', async () => {
  const result = await liveClaimsForTree({
    claims: [claim, { ...claim, id: 'self', holderId: 'self-run' }],
    processIds: ['42'],
    attemptAlive: () => true,
    excludeAttemptHolderId: 'self-run',
  })
  expect(result.liveClaims).toEqual([
    { holderKind: 'attempt', holderId: 'run' },
    { holderKind: 'process', holderId: '42' },
  ])
  expect(result.deadClaims).toEqual([])
})

test.each([
  [
    { kind: 'cursor-names-tree', cursorId: '12', workflow: 'ship-task', reference: ' --cursor 12' },
    'keep',
    'cursor 12',
  ],
  [{ kind: 'live-run', runId: 'other-run' }, 'keep', 'other-run'],
  [{ kind: 'unreadable', what: 'open workflow cursors' }, 'stop', 'open workflow cursors'],
] as const)('reconciliation preserves a tree with holder %j', async (holder, kind, name) => {
  const result = await reconcileChangeTrees({
    machine: 'machine',
    ports: {
      runTreeHolders: () => [holder],
      listTrees: async () => [{ change, tree }],
      listClaims: async () => [],
      clearClaim: async () => {},
      observe: async () => ({
        present: true,
        lockReason: `${PLATFORM_SLUG} change e2`,
        dirty: [],
        landed: true,
        unpushed: 0,
        cwdScanMs: 0,
        processIds: [],
      }),
      teardown: async () => ({ kind: 'released' }),
      recordMeasure: () => {},
    },
  })
  expect(result.reports).toEqual([
    expect.objectContaining({
      kind,
      reason: expect.stringContaining(name),
      remedy: expect.any(String),
    }),
  ])
})
