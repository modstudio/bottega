import { expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { addRun } from '../../test/fixtures/store.ts'
import {
  releaseChangeTreeByPath as closeOutRelease,
  reclaimMachineChangeTree,
  reconcileMachineChangeTrees as reconcileForSweep,
} from '../close/change-tree-release.ts'
import { closeOutRun, releaseRunFailoverAttempts } from '../close/close-out.ts'
import { db } from '../database/db.ts'
import { acquireIssueLease } from '../issue/issue-lease.ts'
import { machineId } from '../record/machine-identity.ts'
import { RecordApiRequestError, recordApiClient } from '../record/record-api-client.ts'
import { ProjectRecordDestinationRefusal } from '../record/record-project-destination-client.ts'
import * as processInventory from '../resources/process-inventory.ts'
import * as worktreeRemove from '../worktree/worktree-remove.ts'
import { LiveClaimRemovalError } from './change-tree-teardown.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import {
  assertPlainRemovalHasNoLiveClaim,
  childOrphanReports,
  executeForcedReclaim,
  guardedPlainRemoval,
  isChangeTreePath,
  reclaimChangeTreeRefusal,
  reconcileLeaseDisposition,
  reconcileMachineChangeTrees,
  releaseChangeTreeByPath,
  teardownRecordedChangeTree,
} from './reconciler-adapter.ts'
import { keepAttemptNumber, recordTeardownKeep } from './reconciler-teardown-keep.ts'
import type { RunTreeHolderFact } from './run-tree-holder.ts'
import { filterProcessClaims } from './tree-services.ts'

test('process claims drop own groups and exclusions while retaining foreign holders', () => {
  expect(
    filterProcessClaims({
      tree: '/project/tree',
      cwdByPid: new Map([
        [41, '/project/tree'],
        [42, '/project/tree'],
        [43, '/project/tree'],
        [44, '/project/other'],
      ]),
      processFacts: [
        { pid: 41, pgid: 41 },
        { pid: 42, pgid: 42 },
        { pid: 43, pgid: 43 },
        { pid: 44, pgid: 44 },
      ],
      excludedPids: new Set([41]),
      ownGroups: new Set([42]),
    }),
  ).toEqual(['43'])
})

test('child orphan inventory skips Docker when no switched recipe or hosted child uses Compose', () => {
  const commands: string[] = []
  const spawned = spyOn(Bun, 'spawnSync').mockImplementation(((args: string[]) => {
    commands.push(args.join(' '))
    return {
      exitCode: 0,
      stdout: Buffer.from(''),
      stderr: Buffer.from(''),
      success: true,
      exitedDueToTimeout: false,
    } as ReturnType<typeof Bun.spawnSync>
  }) as typeof Bun.spawnSync)
  try {
    childOrphanReports([])
    expect(commands.filter((command) => command.startsWith('docker compose ls'))).toEqual([])
  } finally {
    spawned.mockRestore()
  }
})
test('unavailable Docker is an unknown inventory gap rather than a stop', () => {
  const spawned = spyOn(Bun, 'spawnSync').mockImplementation((() => {
    throw new Error('spawn docker ENOENT')
  }) as typeof Bun.spawnSync)
  try {
    const reports = childOrphanReports([
      {
        tree: { ...tree, id: '01a28041-4421-7695-a32d-19939cef0d68' },
        children: [
          {
            ...tree,
            id: 'compose-child',
            parentId: '01a28041-4421-7695-a32d-19939cef0d68',
            kind: 'compose',
            name: 't_01a2804144217695a32d19939cef0d68',
            undo: { project: 't_01a2804144217695a32d19939cef0d68', files: [] },
          },
        ],
      },
    ])
    expect(reports.some((report) => report.kind === 'stop')).toBeFalse()
    expect(reports).toContainEqual(
      expect.objectContaining({
        kind: 'unknown',
        reason: 'docker compose ls could not inventory change-tree projects',
      }),
    )
  } finally {
    spawned.mockRestore()
  }
})

test('recipe and database inventory failures are unknown gaps rather than stops', () => {
  const reports = childOrphanReports([], {
    compose: false,
    databaseNames: [],
    errors: ['recipe could not be loaded', 'database inventory timed out'],
  })
  expect(reports).toEqual([
    expect.objectContaining({ kind: 'unknown', reason: 'recipe could not be loaded' }),
    expect.objectContaining({ kind: 'unknown', reason: 'database inventory timed out' }),
  ])
})

test('child orphan reports classify Compose, database, and port inventories without deleting known resources', () => {
  const knownId = '01a28041-4421-7695-a32d-19939cef0d68'
  const knownToken = knownId.replaceAll('-', '')
  const orphanToken = 'f'.repeat(32)
  const reports = childOrphanReports(
    [{ tree: { ...tree, id: knownId }, children: [] }],
    {
      compose: true,
      databaseNames: [`t_${orphanToken}_app`, `t_${knownToken}_app`],
      errors: [],
    },
    {
      compose: () => ({
        names: [`t_${orphanToken}`, `t_${knownToken}`],
        error: null,
      }),
      ports: () => [
        { allocationKey: 'ports:21000', label: orphanToken },
        { allocationKey: 'ports:21010', label: knownToken },
      ],
    },
  )
  expect(reports.map((report) => report.kind).sort()).toEqual([
    'unknown-compose',
    'unknown-database',
    'unknown-ports',
  ])
  expect(reports.every((report) => report.changeId === `unknown-${orphanToken}`)).toBeTrue()
})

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

test.each([
  { cause: 'live-claim', reason: 'live claim: attempt run-after-unlock' },
  { cause: 'issue-lease', reason: 'issue DEV-3083 is held by pid 123' },
] as const)('$cause appearing after unlock prevents plain removal', async ({ cause, reason }) => {
  let removed = false
  await expect(
    guardedPlainRemoval({
      freshDecision: async () => ({
        kind: 'keep',
        cause,
        reason,
        remedy: 'wait for the holder to finish',
      }),
      remove: () => {
        removed = true
        return { ok: true }
      },
    }),
  ).rejects.toThrow(reason)
  expect(removed).toBe(false)
})

const change: LifecycleChangeRecord & { taskKey: string } = {
  id: 'change',
  projectId: 'project',
  taskKey: 'DEV-2088',
  attempt: 1,
  mode: 'default',
  number: null,
  kind: null,
  currentAt: null,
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

async function withRequestedRelease(
  run: (fixture: {
    repository: string
    path: string
    projectId: string
    tree: () => LifecycleResourceRecord
    interruptTeardown: (interrupt: boolean) => void
  }) => Promise<void>,
) {
  const repository = gitRepository('requested-release')
  const path = `${repository}-tree`
  const priorSession = process.env.CLAUDE_CODE_SESSION_ID
  process.env.CLAUDE_CODE_SESSION_ID = 'requested-release-test'
  const projectId = addProject(`requested-release-${crypto.randomUUID()}`, repository)
  db()
    .query('UPDATE project SET settings=? WHERE record_id=?')
    .run(
      JSON.stringify({
        trunk: 'main',
        space: 'space-a',
      }),
      projectId,
    )
  const changeRecord = { ...change, id: crypto.randomUUID(), projectId, outcome: null }
  let treeRecord: LifecycleResourceRecord = {
    ...tree,
    id: '01a28041-4421-7695-a32d-19939cef0d68',
    changeId: changeRecord.id,
    machine: machineId(),
    path,
    desired: 'present',
  }
  let child: LifecycleResourceRecord = {
    ...treeRecord,
    id: 'ports-child',
    parentId: treeRecord.id,
    kind: 'ports',
    path: null,
    branch: null,
  }
  let interrupted = false
  try {
    git(repository, 'update-ref', 'refs/remotes/origin/main', git(repository, 'rev-parse', 'HEAD'))
    git(repository, 'worktree', 'add', '-b', treeRecord.branch!, path)
    git(repository, 'worktree', 'lock', '--reason', `${PLATFORM_SLUG} ${changeRecord.id} e2`, path)
    installRecordApiClient({
      ...createMemoryRecordApiClient(),
      whoami: async () => ({
        user: { id: 'user-a' },
        activeSpaceId: 'space-a',
        personalSpaceId: 'space-a',
        memberships: [{ space_id: 'space-a', slug: 'space-a', role: 'owner', permission: 'write' }],
      }),
      listLifecycleChanges: async ({ projectId: requested }) => ({
        items: requested === projectId ? [changeRecord] : [],
        nextCursor: null,
      }),
      listLifecycleResources: async () => ({ items: [treeRecord, child], nextCursor: null }),
      listLifecycleClaims: async () => ({ items: [], nextCursor: null }),
      takeLifecycleLease: async () => ({
        epoch: changeRecord.epoch,
        leaseUntil: new Date(Date.now() + 60_000).toISOString(),
      }),
      releaseLifecycleLease: async () => ({ released: true }),
      writeLifecycleResourceObservation: async (id, { desired, observed }) => {
        if (id === child.id) {
          if (interrupted) throw new Error('child observation interrupted')
          child = { ...child, desired: desired ?? child.desired, observed }
          return child
        }
        treeRecord = { ...treeRecord, desired: desired ?? treeRecord.desired, observed }
        return treeRecord
      },
    })
    await run({
      repository,
      path,
      projectId,
      tree: () => treeRecord,
      interruptTeardown: (interrupt) => {
        interrupted = interrupt
      },
    })
  } finally {
    installRecordApiClient(createMemoryRecordApiClient())
    if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
    else process.env.CLAUDE_CODE_SESSION_ID = priorSession
    db().query('DELETE FROM project WHERE record_id=?').run(projectId)
    removeGitRepository(path)
    removeGitRepository(repository)
  }
}

const noTreeHolders = async () => () => []

test('a process-held requested release records the desire and reconciles after the process leaves', async () => {
  await withRequestedRelease(async (fixture) => {
    const directories = new Map([[999999, realpathSync(fixture.path)]])
    const cwd = spyOn(processInventory, 'processWorkingDirectories').mockImplementation(() => ({
      values: directories,
      error: null,
    }))
    try {
      const released = await releaseChangeTreeByPath({
        path: fixture.path,
        authority: 'hold',
        readTreeHolders: noTreeHolders,
      })
      expect(released).toMatchObject({
        matched: true,
        result: {
          reports: [
            expect.objectContaining({ kind: 'keep', reason: 'live claim: process 999999' }),
          ],
        },
      })
      expect(fixture.tree().desired).toBe('released')
      directories.clear()
      const retry = await reconcileMachineChangeTrees({
        selector: change.taskKey,
        readTreeHolders: noTreeHolders,
      })
      expect(retry.outcomes).toEqual({ released: 1 })
      expect(fixture.tree().observed).toBe('absent')
      expect(existsSync(fixture.path)).toBeFalse()
    } finally {
      cwd.mockRestore()
    }
  })
})

const namedHolders: RunTreeHolderFact[] = [
  { kind: 'cursor-names-tree', cursorId: '12', workflow: 'ship-task', reference: ' --cursor 12' },
  { kind: 'live-run', runId: 'run-live' },
]

test.each(namedHolders)(
  'a requested release held by $kind leaves the recorded desire untouched',
  async (holder) => {
    await withRequestedRelease(async (fixture) => {
      const released = await releaseChangeTreeByPath({
        path: fixture.path,
        holderId: 'closing-attempt',
        authority: 'hold',
        readTreeHolders: async () => () => [holder],
      })
      expect(released).toMatchObject({
        matched: true,
        result: {
          reports: [
            expect.objectContaining({ kind: 'keep', reason: expect.stringContaining(holder.kind) }),
          ],
        },
      })
      expect(fixture.tree().desired).toBe('present')
    })
  },
)

test.each([
  ['after the first decision', 1],
  ['while the children are torn down', 2],
  ['just before the folder is removed', 3],
])('a cursor opened %s keeps the tree', async (_moment, emptyReads) => {
  await withRequestedRelease(async (fixture) => {
    let reads = 0
    await releaseChangeTreeByPath({
      path: fixture.path,
      authority: 'hold',
      readTreeHolders: async () => {
        reads += 1
        const open = reads > emptyReads
        return () => (open ? [namedHolders[0]!] : [])
      },
    })
    expect(existsSync(fixture.path)).toBeTrue()
    expect(fixture.tree().observed).toBe(emptyReads === 1 ? 'present' : 'unknown')
  })
})

test('an interrupted teardown leaves the release selected by the next pass', async () => {
  await withRequestedRelease(async (fixture) => {
    const undo = spyOn(worktreeRemove, 'teardownChangeTreeChildren').mockReturnValue({ ok: true })
    try {
      fixture.interruptTeardown(true)
      const released = await releaseChangeTreeByPath({
        path: fixture.path,
        authority: 'hold',
        readTreeHolders: noTreeHolders,
      })
      expect(released).toMatchObject({
        matched: true,
        result: {
          reports: [
            expect.objectContaining({ kind: 'stop', reason: 'child observation interrupted' }),
          ],
        },
      })
      expect(undo).toHaveBeenCalledTimes(1)
      expect(fixture.tree().desired).toBe('released')
      expect(fixture.tree().observed).toBe('unknown')
      expect(existsSync(fixture.path)).toBeTrue()
      fixture.interruptTeardown(false)
      const retry = await reconcileMachineChangeTrees({
        selector: change.taskKey,
        readTreeHolders: noTreeHolders,
      })
      expect(retry.outcomes).toEqual({ released: 1 })
      expect(existsSync(fixture.path)).toBeFalse()
    } finally {
      undo.mockRestore()
    }
  })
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

test('a plain-remove keep after a done clean attempt uses the next attempt number', () => {
  expect(keepAttemptNumber(3, [{ stage: 'clean', attempt: 3, status: 'done' }])).toBe(4)
  expect(keepAttemptNumber(3, [{ stage: 'clean', attempt: 3, status: 'running' }])).toBe(3)
})

test('a repeated teardown keep with the same message does not write the waiting attempt again', async () => {
  let writes = 0
  const service = {
    attempts: async () => [
      { stage: 'clean', attempt: change.attempt, status: 'waiting', error: 'kept branch topic' },
    ],
    writeAttempt: async () => {
      writes += 1
      return true
    },
  } as unknown as LifecycleService
  await recordTeardownKeep({
    row: {
      change,
      tree,
      projectName: 'project',
      projectPath: '/project',
      landingBranch: 'main',
      destination: { destinationSpaceId: 'space' },
    },
    service,
    ownerSession: 'session',
    message: 'kept branch topic',
  })
  expect(writes).toBe(0)
})

test('a changed teardown keep writes the next clean attempt', async () => {
  const writes: { attempt: number; error?: string | null }[] = []
  const service = {
    attempts: async () => [
      { stage: 'clean', attempt: change.attempt, status: 'waiting', error: 'old message' },
      { stage: 'clean', attempt: 4, status: 'done', error: null },
    ],
    writeAttempt: async (
      _changeId: string,
      attempt: { attempt: number; error?: string | null },
    ) => {
      writes.push(attempt)
      return true
    },
  } as unknown as LifecycleService
  await recordTeardownKeep({
    row: {
      change,
      tree,
      projectName: 'project',
      projectPath: '/project',
      landingBranch: 'main',
      destination: { destinationSpaceId: 'space' },
    },
    service,
    ownerSession: 'session',
    message: 'new message',
  })
  expect(writes).toEqual([expect.objectContaining({ attempt: 5, error: 'new message' })])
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

test('forced reclaim removes the tree but keeps its unlanded branch and archive reachable', async () => {
  const repository = gitRepository('forced-reclaim')
  const worktreePath = `${repository}-tree`
  const projectName = `forced-reclaim-${crypto.randomUUID()}`
  const branch = 'DEV-2909-forced-reclaim'
  const priorSession = process.env.CLAUDE_CODE_SESSION_ID
  const keepMessages: string[] = []
  const keepRemedies: string[] = []
  const cleanAttempts: { stage: string; attempt: number; status: string }[] = []
  let observations = 0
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
      attempts: async () => cleanAttempts,
      writeAttempt: async (
        _changeId: string,
        attempt: {
          stage: string
          attempt: number
          status: string
          error?: string
          remedy?: string
        },
      ) => {
        keepMessages.push(attempt.error ?? '')
        keepRemedies.push(attempt.remedy ?? '')
        cleanAttempts.push(attempt)
        return true
      },
      writeResourceObservation: async () => {
        observations += 1
        return {
          ...reclaimTree,
          desired: 'released',
          observed: 'absent',
        }
      },
    } as unknown as LifecycleService
    const message = await executeForcedReclaim({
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
      readTreeHolders: async () => () => [],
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
    expect(git(repository, 'rev-parse', branch)).toBe(tip)
    expect(keepMessages).toEqual([
      `kept branch ${branch} with 1 unlanded commits; archived at ${disposal!.archive_ref}`,
    ])
    expect(message).toBe(keepMessages[0])
    expect(keepRemedies).toEqual([
      `land the branch, or dispose it with \`${PLATFORM_SLUG} tree branch dispose ${projectName}:${branch}\``,
    ])
    expect(existsSync(worktreePath)).toBeFalse()

    const secondMessage = await executeForcedReclaim({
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
      readTreeHolders: async () => () => [],
    })
    expect(secondMessage).toBe(message)
    expect(keepMessages).toHaveLength(1)
    expect(observations).toBe(4)
    expect(
      db()
        .query<{ count: number }, [string, string]>(
          `SELECT count(*) AS count FROM branch_disposal
           WHERE project_record_id=(SELECT record_id FROM project WHERE name=?) AND branch=?`,
        )
        .get(projectName, branch)?.count,
    ).toBe(1)
  } finally {
    if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
    else process.env.CLAUDE_CODE_SESSION_ID = priorSession
    removeGitRepository(worktreePath)
    removeGitRepository(repository)
  }
})

test('a cursor opened after the first release decision stops teardown', async () => {
  const repository = gitRepository('fresh-cursor')
  const path = `${repository}-tree`
  const branch = 'fresh-cursor'
  try {
    git(repository, 'update-ref', 'refs/remotes/origin/main', git(repository, 'rev-parse', 'HEAD'))
    git(repository, 'worktree', 'add', '-b', branch, path)
    git(repository, 'worktree', 'lock', '--reason', `${PLATFORM_SLUG} change e2`, path)
    const result = await teardownRecordedChangeTree({
      row: {
        change,
        tree: { ...tree, branch, path, machine: 'machine' },
        projectName: 'fresh-cursor',
        projectPath: repository,
        landingBranch: 'main',
        destination: { destinationSpaceId: 'space' },
      },
      service: { claims: async () => [] } as unknown as LifecycleService,
      machine: 'machine',
      ownerSession: 'fresh-cursor',
      authority: 'hold',
      decision: { kind: 'release' },
      readTreeHolders: async () => () => [
        {
          kind: 'cursor-names-tree',
          cursorId: '12',
          workflow: 'ship-task',
          reference: ' --cursor 12',
        },
      ],
    })
    expect(result).toMatchObject({ kind: 'kept', decision: { cause: 'cursor-names-tree' } })
    expect(existsSync(path)).toBeTrue()
    expect(git(repository, 'rev-parse', branch)).toBe(git(path, 'rev-parse', 'HEAD'))
  } finally {
    rmSync(path, { recursive: true, force: true })
    rmSync(repository, { recursive: true, force: true })
  }
})

test('a requested release with a hosted port child still runs recipe teardown before removal', async () => {
  await withRequestedRelease(async ({ path }) => {
    const tornDown: boolean[] = []
    const undo = spyOn(worktreeRemove, 'teardownChangeTreeChildren').mockImplementation(
      ({ worktree }) => {
        tornDown.push(existsSync(worktree.path))
        return { ok: true }
      },
    )
    try {
      const release = await releaseChangeTreeByPath({
        path,
        authority: 'hold',
        readTreeHolders: noTreeHolders,
      })
      expect(release.matched).toBeTrue()
      expect(tornDown).toEqual([true])
      expect(existsSync(path)).toBeFalse()
    } finally {
      undo.mockRestore()
    }
  })
})

test.each([false, true])(
  'requested close-out protects an ambiguous tree with unique work (%s)',
  async (dirty) => {
    await withRequestedRelease(async ({ path, tree, projectId }) => {
      const id = addRun({
        agent: 'codex',
        job: 'implement',
        status: 'ok',
        projectRecordId: projectId,
      })
      try {
        db().query('UPDATE run SET worktree=? WHERE record_id=?').run(path, id)
        if (dirty) writeFileSync(join(path, 'untracked.txt'), 'agent work')
        const result = await closeOutRun(id, {
          intent: 'requested',
          releaseChangeTree: closeOutRelease,
        })
        expect(existsSync(path)).toBe(dirty)
        if (dirty) expect(result.detail).toContain('unique work')
        else expect(tree().observed).toBe('absent')
      } finally {
        db().query('DELETE FROM run WHERE record_id=?').run(id)
      }
    })
  },
)

test('reconcile settles stale present observation after the folder has gone', async () => {
  await withRequestedRelease(async ({ path, tree }) => {
    tree().desired = 'released'
    rmSync(path, { recursive: true, force: true })
    const result = await reconcileMachineChangeTrees({
      selector: tree().changeId,
      readTreeHolders: noTreeHolders,
    })
    expect(result.outcomes.released).toBe(1)
    expect(tree().observed).toBe('absent')
  })
})

test.each([true, false])(
  'close-out holds a change tree with locked=%s when membership is lost',
  async (locked) => {
    await withRequestedRelease(async ({ repository, path, tree, projectId }) => {
      const branch = tree().branch!
      const id = addRun({
        agent: 'codex',
        job: 'implement',
        status: 'ok',
        projectRecordId: projectId,
      })
      try {
        db()
          .query('UPDATE run SET worktree=?, minted_branch=? WHERE record_id=?')
          .run(path, branch, id)
        db()
          .query('UPDATE project SET settings=? WHERE record_id=?')
          .run(JSON.stringify({ trunk: 'main', space: 'lost-space' }), projectId)
        if (!locked) git(repository, 'worktree', 'unlock', path)
        await expect(
          closeOutRun(id, { intent: 'requested', releaseChangeTree: closeOutRelease }),
        ).rejects.toThrow(ProjectRecordDestinationRefusal)
        expect(existsSync(path)).toBeTrue()
        expect(git(repository, 'rev-parse', `refs/heads/${branch}`)).toBe(
          git(path, 'rev-parse', 'HEAD'),
        )
        const inventory = git(repository, 'worktree', 'list', '--porcelain')
        expect(inventory.includes(`locked ${PLATFORM_SLUG} ${tree().changeId} e2`)).toBe(locked)
        if (locked) {
          const selector = tree().changeId
          await expect(reclaimMachineChangeTree(selector)).rejects.toThrow(
            `no change tree matches ${selector} among projects that could be read. Could not read requested-release-`,
          )
          await expect(reclaimMachineChangeTree(selector)).rejects.toThrow(/lost-space/)
        }
      } finally {
        db().query('DELETE FROM run WHERE record_id=?').run(id)
      }
    })
  },
)

test('close-out releases project B’s change tree while project A’s hosted read fails', async () => {
  await withRequestedRelease(async ({ path, tree, projectId }) => {
    const repositoryA = gitRepository('lost-membership')
    const pathA = `${repositoryA}-tree`
    const projectA = addProject(`lost-membership-${crypto.randomUUID()}`, repositoryA)
    const id = addRun({
      agent: 'codex',
      job: 'implement',
      status: 'ok',
      projectRecordId: projectId,
    })
    try {
      db().query('UPDATE run SET worktree=? WHERE record_id=?').run(path, id)
      db()
        .query('UPDATE project SET settings=? WHERE record_id=?')
        .run(JSON.stringify({ trunk: 'main', space: 'lost-space' }), projectA)
      git(repositoryA, 'worktree', 'add', '--detach', pathA, 'HEAD')
      await expect(isChangeTreePath(pathA)).rejects.toThrow(ProjectRecordDestinationRefusal)
      await expect(isChangeTreePath(repositoryA)).rejects.toThrow(ProjectRecordDestinationRefusal)
      db()
        .query('UPDATE project SET settings=? WHERE record_id=?')
        .run(JSON.stringify({ trunk: 'main', space: 'space-a' }), projectA)
      const client = recordApiClient()
      installRecordApiClient({
        ...client,
        listLifecycleChanges: async (query, options) => {
          if (query.projectId === projectA) throw new Error('project A hosted read failed')
          return client.listLifecycleChanges(query, options)
        },
      })
      await expect(isChangeTreePath(pathA)).rejects.toThrow('project A hosted read failed')
      await closeOutRun(id, { intent: 'requested', releaseChangeTree: closeOutRelease })
      expect(tree().observed).toBe('absent')
      expect(existsSync(path)).toBeFalse()
    } finally {
      db().query('DELETE FROM run WHERE record_id=?').run(id)
      db().query('DELETE FROM project WHERE record_id=?').run(projectA)
      removeGitRepository(pathA)
      removeGitRepository(repositoryA)
    }
  })
})

test.each([
  'coordinator',
  'sweep',
  'operator-removal',
  'landed',
  'failed-provision',
  'tree reclaim',
] as const)('%s respects its authority over a live issue lease', async (operation) => {
  await withRequestedRelease(async ({ path, tree, projectId }) => {
    const platform = addProject(PLATFORM_SLUG, path)
    db()
      .query('UPDATE project SET settings=? WHERE record_id=?')
      .run(JSON.stringify({ trunk: 'main', space: 'space-a' }), platform)
    const id = addRun({
      agent: 'codex',
      job: 'issue-worker',
      status: 'ok',
      projectRecordId: projectId,
    })
    const issue = 'DEV-3083'
    const lease = acquireIssueLease(issue)
    if (!lease) throw new Error('could not acquire fixture issue lease')
    try {
      db()
        .query('UPDATE run SET worktree=?, label=? WHERE record_id=?')
        .run(path, `issue ${issue} fix`, id)
      if (operation === 'coordinator') {
        const closed = await closeOutRun(id, {
          intent: 'terminal',
          releaseChangeTree: closeOutRelease,
        })
        expect(closed).toMatchObject({
          outcome: 'held',
          detail: expect.stringContaining(`issue ${issue} is held by pid ${process.pid}`),
        })
        expect(existsSync(path)).toBeTrue()

        const common = git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir')
        const leasePath = join(common, 'orch-issue-leases', `${issue}.lock`)
        writeFileSync(leasePath, 'unreadable')
        expect(
          await closeOutRun(id, { intent: 'requested', releaseChangeTree: closeOutRelease }),
        ).toMatchObject({
          outcome: 'held',
          detail: expect.stringContaining('issue lease could not be read'),
        })
        expect(existsSync(path)).toBeTrue()
        writeFileSync(leasePath, JSON.stringify({ pid: process.pid }))

        expect(await releaseRunFailoverAttempts(id)).toMatchObject([{ outcome: 'absent' }])
      } else if (operation === 'sweep') {
        tree().desired = 'released'
        expect((await reconcileForSweep(tree().changeId)).reports).toContainEqual(
          expect.objectContaining({
            kind: 'keep',
            reason: expect.stringContaining(`issue ${issue} is held by pid ${process.pid}`),
          }),
        )
        expect(existsSync(path)).toBeTrue()
        lease.release()
        expect((await reconcileForSweep(tree().changeId)).outcomes.released).toBe(1)
      } else if (operation === 'tree reclaim') {
        await expect(reclaimMachineChangeTree(tree().changeId)).rejects.toThrow(
          `issue ${issue} is held by pid ${process.pid}; wait for the coordinator to finish checking issue ${issue}`,
        )
        expect(existsSync(path)).toBeTrue()
        lease.release()
        await reclaimMachineChangeTree(tree().changeId)
      } else {
        const release = () =>
          closeOutRelease({
            path,
            holderId: id,
            excludedRoot: id,
            intent: operation,
            landingProven: operation === 'landed',
          })
        if (operation !== 'failed-provision') {
          expect(
            await closeOutRun(id, { intent: operation, releaseChangeTree: closeOutRelease }),
          ).toMatchObject({
            outcome: 'held',
            detail: expect.stringContaining(`issue ${issue} is held by pid ${process.pid}`),
          })
          expect((await release()).result?.reports).toContainEqual(
            expect.objectContaining({
              kind: 'keep',
              reason: expect.stringContaining(`issue ${issue} is held by pid ${process.pid}`),
            }),
          )
          expect(existsSync(path)).toBeTrue()
          lease.release()
        }
        expect((await release()).result?.reports).toContainEqual(
          expect.objectContaining({ kind: 'released' }),
        )
      }
      expect(existsSync(path)).toBeFalse()
    } finally {
      lease.release()
      db().query('DELETE FROM run WHERE record_id=?').run(id)
      db().query('DELETE FROM project WHERE record_id=?').run(platform)
    }
  })
})

test.each(['unlocked', 'locked', 'unreachable'] as const)(
  'reconciler distinguishes an unavailable project destination from a failed read (%s)',
  async (scenario) => {
    const repository = gitRepository('missing-record-destination')
    const hostedRepository = gitRepository('hosted-record-destination')
    const treePath = join(repository, '.claude', 'worktrees', 'held')
    const priorSession = process.env.CLAUDE_CODE_SESSION_ID
    const name = `no-destination-${crypto.randomUUID()}`
    const projectA = addProject(name, repository)
    const projectB = addProject(`hosted-${crypto.randomUUID()}`, hostedRepository)
    process.env.CLAUDE_CODE_SESSION_ID = 'test-destination-reconcile'
    db()
      .query('UPDATE project SET settings=? WHERE record_id=?')
      .run(JSON.stringify({ trunk: 'main', space: 'space-a' }), projectB)
    const read = new Set<string>()
    try {
      if (scenario === 'locked') {
        mkdirSync(join(treePath, '..'), { recursive: true })
        git(repository, 'worktree', 'add', '--detach', treePath, 'HEAD')
        git(
          repository,
          'worktree',
          'lock',
          '--reason',
          `${PLATFORM_SLUG} ${crypto.randomUUID()} e2`,
          treePath,
        )
      }
      installRecordApiClient({
        ...createMemoryRecordApiClient(),
        whoami: async () => ({
          user: { id: 'user-a' },
          activeSpaceId: 'space-a',
          personalSpaceId: 'space-a',
          memberships: [
            { space_id: 'space-a', slug: 'space-a', role: 'owner', permission: 'write' },
          ],
        }),
        listLifecycleChanges: async ({ projectId }) => {
          read.add(projectId)
          if (scenario === 'unreachable')
            throw new RecordApiRequestError('record offline', 'unreachable')
          return { items: [], nextCursor: null }
        },
      })
      const pass = reconcileMachineChangeTrees({ readTreeHolders: noTreeHolders })
      if (scenario === 'unreachable') {
        await expect(pass).rejects.toThrow('record offline')
      } else {
        const result = await pass
        const reports = result.maintenance.filter((report) => report.project === name)
        if (scenario === 'locked') {
          expect(reports).toEqual([
            {
              project: name,
              kind: 'held',
              reason: expect.stringContaining(`project set ${name} --space`),
            },
          ])
        } else {
          expect(reports).toEqual([])
        }
      }
      expect(read.has(projectA)).toBe(false)
      expect(read.has(projectB)).toBe(true)
    } finally {
      installRecordApiClient(null)
      if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
      else process.env.CLAUDE_CODE_SESSION_ID = priorSession
      db().query('DELETE FROM project WHERE record_id IN (?,?)').run(projectA, projectB)
      removeGitRepository(repository)
      removeGitRepository(hostedRepository)
    }
  },
)
