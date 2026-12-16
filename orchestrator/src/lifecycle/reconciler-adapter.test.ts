import { expect, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleChangeRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import {
  addProject,
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { db } from '../database/db.ts'
import { LiveClaimRemovalError } from './change-tree-teardown.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import { reconcileChangeTrees } from './reconciler.ts'
import {
  assertPlainRemovalHasNoLiveClaim,
  executeForcedReclaim,
  guardedPlainRemoval,
  keepAttemptNumber,
  leasedChangeTreeReleaseResult,
  matchesChangeSelector,
  projectChangeRows,
  reclaimChangeTreeRefusal,
  reconcileLeaseDisposition,
  selectedChangeTreeRow,
} from './reconciler-adapter.ts'

test('plain removal guard rejects the last fresh decision when it contains a live claim', () => {
  expect(() =>
    assertPlainRemovalHasNoLiveClaim({
      kind: 'keep',
      cause: 'live-claim',
      reason: 'live claim: attempt run-1',
      remedy: 'the machine reconciler will retry after the named holder exits',
    }),
  ).toThrow(LiveClaimRemovalError)
  expect(() => assertPlainRemovalHasNoLiveClaim({ kind: 'release' })).not.toThrow()
})

test('a live claim appearing after unlock is refused before plain removal and leaves the tree', async () => {
  let removed = false
  await expect(
    guardedPlainRemoval({
      freshDecision: async () => ({
        kind: 'keep',
        cause: 'live-claim',
        reason: 'live claim: attempt run-after-unlock',
        remedy: 'the machine reconciler will retry after the named holder exits',
      }),
      remove: () => {
        removed = true
        return { ok: true }
      },
    }),
  ).rejects.toThrow(LiveClaimRemovalError)
  expect(removed).toBe(false)
})

const change: LifecycleChangeRecord = {
  id: 'change',
  projectId: 'project',
  taskKey: 'DEV-2088',
  attempt: 1,
  mode: 'default',
  currentStage: null,
  outcome: 'done',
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
  path: '/retired/project/.claude/worktrees/change',
  branch: 'DEV-2088-change',
  desired: 'released',
  observed: 'present',
  observedAt: null,
  epoch: 2,
  undo: null,
  createdAt: change.createdAt,
  updatedAt: change.updatedAt,
}

test('row selection leaves open and foreign-machine trees untouched', () => {
  expect(
    selectedChangeTreeRow({
      change: { ...change, outcome: null },
      tree: { ...tree, desired: 'present' },
      machine: 'machine',
    }),
  ).toBe(false)
  expect(selectedChangeTreeRow({ change, tree, machine: 'another-machine' })).toBe(false)
  expect(selectedChangeTreeRow({ change, tree, machine: 'machine' })).toBe(true)
})

test('one selector matcher accepts a change id or task key', () => {
  expect(matchesChangeSelector(change, undefined)).toBeTrue()
  expect(matchesChangeSelector(change, change.id)).toBeTrue()
  expect(matchesChangeSelector(change, change.taskKey)).toBeTrue()
  expect(matchesChangeSelector(change, 'DEV-other')).toBeFalse()
})

test('the pass skips another live lease and reuses this session lease without bumping its epoch', () => {
  const leased = {
    ...change,
    ownerSession: 'owner',
    leaseUntil: new Date(Date.now() + 60_000).toISOString(),
    epoch: 7,
  }
  expect(reconcileLeaseDisposition(leased, 'other')).toBe('held')
  expect(reconcileLeaseDisposition(leased, 'owner')).toBe('reuse')
  expect(leased.epoch).toBe(7)
})

test('a release verb reports another session lease as a pending keep', () => {
  expect(leasedChangeTreeReleaseResult(change)).toMatchObject({
    outcomes: { keep: 1 },
    reports: [
      {
        kind: 'keep',
        reason: 'leased by another session',
        remedy: `${PLATFORM_SLUG} change reconcile ${change.taskKey}`,
      },
    ],
  })
})

test('a plain-remove keep after a done clean attempt uses the next attempt number', () => {
  expect(keepAttemptNumber(3, [{ stage: 'clean', attempt: 3, status: 'done' }])).toBe(4)
  expect(keepAttemptNumber(3, [{ stage: 'clean', attempt: 3, status: 'running' }])).toBe(3)
})

test('reclaim refuses another machine and a live claim, but accepts a clean owned tree', () => {
  expect(reclaimChangeTreeRefusal({ treeMachine: 'other', machine: 'this' })).toContain(
    'belongs to machine other',
  )
  expect(
    reclaimChangeTreeRefusal({
      treeMachine: 'this',
      machine: 'this',
      decision: {
        kind: 'keep',
        cause: 'live-claim',
        reason: 'live claim: attempt run-1',
        remedy: 'retry',
      },
    }),
  ).toBe('live claim: attempt run-1')
  expect(reclaimChangeTreeRefusal({ treeMachine: 'this', machine: 'this' })).toBeNull()
})

test('forced reclaim archives unlanded commits before removal and keeps them reachable', async () => {
  const repository = gitRepository('forced-reclaim')
  const worktreePath = `${repository}-tree`
  const projectName = `forced-reclaim-${crypto.randomUUID()}`
  const branch = 'DEV-2909-forced-reclaim'
  const priorSession = process.env.CLAUDE_CODE_SESSION_ID
  try {
    process.env.CLAUDE_CODE_SESSION_ID = 'forced-reclaim-test'
    addProject(projectName, repository)
    const base = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'update-ref', 'refs/remotes/origin/main', base)
    git(repository, 'branch', branch, base)
    git(repository, 'worktree', 'add', worktreePath, branch)
    writeFileSync(join(worktreePath, 'unique.txt'), 'unique work\n')
    git(worktreePath, 'add', 'unique.txt')
    git(worktreePath, 'commit', '-m', 'unique work')
    const tip = git(worktreePath, 'rev-parse', 'HEAD')
    git(repository, 'worktree', 'lock', '--reason', `${PLATFORM_SLUG} change e2`, worktreePath)

    const reclaimTree = { ...tree, path: worktreePath, branch, machine: 'machine' }
    const service = {
      claims: async () => [],
      writeResourceObservation: async () => ({
        ...reclaimTree,
        desired: 'released',
        observed: 'absent',
      }),
    } as unknown as LifecycleService
    await executeForcedReclaim({
      row: {
        change,
        tree: reclaimTree,
        projectName,
        projectPath: repository,
        landingBranch: 'main',
        destination: { destinationSpaceId: 'space' },
      },
      service,
      machine: 'machine',
      ownerSession: 'forced-reclaim-test',
    })

    const disposal = db()
      .query<{ archive_ref: string; reason: string }, [string, string]>(
        `SELECT archive_ref,reason FROM branch_disposal
         WHERE project_record_id=(SELECT record_id FROM project WHERE name=?) AND branch=?
         ORDER BY disposed_at DESC LIMIT 1`,
      )
      .get(projectName, branch)
    expect(disposal?.reason).toBe('change-release')
    expect(git(repository, 'rev-parse', disposal!.archive_ref)).toBe(tip)
    expect(existsSync(worktreePath)).toBeFalse()
  } finally {
    if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
    else process.env.CLAUDE_CODE_SESSION_ID = priorSession
    removeGitRepository(worktreePath)
    removeGitRepository(repository)
  }
})

test('#2088 reconciler releases a retired project row using its recorded path', async () => {
  const service = {
    list: async () => ({ items: [change], nextCursor: null }),
    resources: async () => [tree],
  } as unknown as LifecycleService
  const rows = await projectChangeRows({
    project: {
      name: 'retired',
      path: '/retired/project',
      recordId: 'project',
      settings: { trunk: 'main' },
    } as never,
    selector: undefined,
    machine: 'machine',
    selectedOnly: true,
    service,
    destination: { destinationSpaceId: 'space' },
  })
  const releasedPaths: string[] = []
  await reconcileChangeTrees({
    machine: 'machine',
    ports: {
      listTrees: async () => rows,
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
        releasedPaths.push(row.tree.path!)
        return { kind: 'released' }
      },
      recordMeasure: () => {},
    },
  })
  expect(rows[0]?.projectPath).toBe('/retired/project')
  expect(releasedPaths).toEqual(['/retired/project/.claude/worktrees/change'])
})
