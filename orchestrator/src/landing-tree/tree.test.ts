import { expect, spyOn, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  KeyedLifecycleChangeRecord,
  LifecycleAttemptRecord,
  LifecycleClaimRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { useHostedRecordFixture } from '../../test/fixtures/hosted-record-authority.ts'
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
import { addOpenCursorWorktree } from '../../test/fixtures/workflow.ts'
import { closeOutKeepTreeDecision } from '../close/tree-keep.ts'
import { db } from '../database/db.ts'
import { removeHookTree } from '../hook-tree/tree.ts'
import { type ChangeTreeCreatePorts, createChangeTree } from '../lifecycle/change-tree-create.ts'
import { treeIdentity } from '../lifecycle/tree-identity.ts'
import { PORT_BLOCK_SIZE } from '../recipe/recipe-schema.ts'
import * as processInventory from '../resources/process-inventory.ts'
import { acquireRunLease } from '../run/run-lease.ts'
import { openCursorWorktrees } from '../workflow/workflow-cursor-worktrees.ts'
import { LANDING_TREE_JOB } from './landing-tree.ts'
import {
  landingTreeCursorBindingWarning,
  landingTreeSeedRequest,
  landingTreeSourceRun,
  openLandingTree,
  releaseFailedLandingTree,
  releaseFailedLandingTreeAfterError,
} from './tree.ts'

test('landing-tree seed request carries the recorded launch seed', () => {
  expect(
    landingTreeSeedRequest({
      requested: undefined,
      recordedLaunchSeed: 'recorded',
      project: null,
      tool: null,
      baseRef: 'tip',
    }),
  ).toMatchObject({ requested: undefined, inherited: 'recorded', baseRef: 'tip' })
})

test('landing tree opening resolves a root run by its UUID', () => {
  const root = addRun({ agent: 'codex', job: 'implement', status: 'ok' })
  expect(landingTreeSourceRun(root)).toMatchObject({
    root: { record_id: root },
    latest: { record_id: root },
  })
})

test('landing tree opening resolves a turn to its root and latest UUID', () => {
  const root = addRun({ agent: 'codex', job: 'implement', status: 'asking' })
  const turn = addRun({ agent: 'codex', job: 'implement', status: 'ok', parent: root, turn: 2 })
  expect(landingTreeSourceRun(turn)).toMatchObject({
    root: { record_id: root },
    latest: { record_id: turn },
  })
})

test('landing tree cursor binding failure before cursor load returns a warning named by record id', async () => {
  const cursorRecordId = newRecordId()
  const warning = await landingTreeCursorBindingWarning(
    cursorRecordId,
    '/work/landing',
    db(),
    async () => {
      throw new Error('binding unavailable')
    },
  )

  expect(warning).toBe(
    `workflow cursor ${cursorRecordId} argument binding failed: binding unavailable`,
  )
})

test('landing tree cursor binding failure after cursor load returns a warning named by number', async () => {
  const cursorRecordId = newRecordId()
  db().exec('PRAGMA foreign_keys=OFF')
  db()
    .query(`INSERT INTO workflow_cursor
      (record_id,number,project,workflow_slug,mode_slug,workflow_key,instance_id,session_id,
       workflow_version_record_id,catalogue_version_record_id,args,total_steps,created_at,updated_at)
      VALUES (?,98123,'fixture','explore','default','','instance',NULL,?,?,?,3,?,?)`)
    .run(
      cursorRecordId,
      newRecordId(),
      newRecordId(),
      '{malformed',
      new Date().toISOString(),
      new Date().toISOString(),
    )

  await expect(
    landingTreeCursorBindingWarning(cursorRecordId, '/work/landing', db()),
  ).resolves.toContain('workflow cursor 98123 argument binding failed:')
})

test('failed creation settles its worktree claim after the recipe already removed the directory', async () => {
  const id = addRun({ agent: '(architect)', job: 'landing-tree', status: 'failed' })
  const missing = `/no-such-landing-tree-${id}`
  db().query('UPDATE run SET worktree=?, cwd=? WHERE record_id=?').run(missing, missing, id)
  db()
    .query(
      `INSERT INTO resource_claim
       (record_id, root_run_record_id,run_record_id,kind,allocation_key,state,claimed_at)
       VALUES ('${newRecordId()}', ?,?,'worktree',?,'claimed',?)`,
    )
    .run(id, id, missing, '2026-09-22T00:00:00.000Z')

  expect(await releaseFailedLandingTree(id)).toEqual([])

  expect(
    db()
      .query("SELECT state FROM resource_claim WHERE root_run_record_id=? AND kind='worktree'")
      .get(id),
  ).toEqual({ state: 'absent' })
})

test.each(['take-claim-failure', 'live-claim-refusal'] as const)(
  'tree open binds its run change before a later attempt and leaves the adopted tree after %s',
  async (failure) => {
    const repository = gitRepository(`landing-adopt-${failure}`)
    const projectName = `landing-adopt-${failure}-${crypto.randomUUID()}`
    const projectId = addProject(projectName, repository)
    const branchTemplate = '{key}-orch-{id}'
    const change: KeyedLifecycleChangeRecord = {
      id: newRecordId(),
      projectId,
      taskKey: 'DEV-2928',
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
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
    }
    const laterChange = { ...change, id: newRecordId(), attempt: 2, epoch: 3 }
    const identity = treeIdentity(change, { path: repository, branchTemplate })
    const laterIdentity = treeIdentity(laterChange, { path: repository, branchTemplate })
    const branch = identity.branch
    const tree: LifecycleResourceRecord = {
      id: newRecordId(),
      changeId: change.id,
      parentId: null,
      name: null,
      machine: 'test-machine',
      kind: 'tree',
      path: identity.path,
      branch,
      desired: 'present',
      observed: 'present',
      observedAt: null,
      epoch: change.epoch,
      undo: null,
      createdAt: change.createdAt,
      updatedAt: change.updatedAt,
    }
    const source = addRun({
      agent: 'codex',
      job: 'implement',
      status: 'ok',
      repo: projectName,
      projectRecordId: projectId,
    })
    const priorSession = process.env.CLAUDE_CODE_SESSION_ID
    let liveLease: ReturnType<typeof acquireRunLease> | null = null
    try {
      process.env.CLAUDE_CODE_SESSION_ID = `landing-adopt-${failure}`
      db()
        .query('UPDATE project SET settings=? WHERE record_id=?')
        .run(
          JSON.stringify({
            trunk: 'main',
            space: 'space-a',
            worktree: { branch: branchTemplate, recipe: {} },
          }),
          projectId,
        )
      db()
        .query(
          'UPDATE run SET cwd=?,launch_cwd=?,launch_key=?,branch=?,base_commit=? WHERE record_id=?',
        )
        .run(
          repository,
          repository,
          'DEV-2928',
          branch,
          git(repository, 'rev-parse', 'HEAD'),
          source,
        )
      git(repository, 'branch', branch, 'HEAD')
      mkdirSync(dirname(identity.path), { recursive: true })
      git(repository, 'worktree', 'add', identity.path, branch)
      git(repository, 'worktree', 'lock', '--reason', identity.lockReason, identity.path)

      let claims: LifecycleClaimRecord[] = []
      if (failure === 'live-claim-refusal') {
        const liveRun = addRun({ agent: 'codex', job: 'implement', status: 'running' })
        liveLease = acquireRunLease(liveRun)
        claims = [
          {
            id: newRecordId(),
            resourceId: tree.id,
            holderKind: 'attempt',
            holderId: liveRun,
            machine: 'test-machine',
            liveUntil: null,
            createdAt: change.createdAt,
            clearedAt: null,
          },
        ]
      }
      const client = createMemoryRecordApiClient()
      installRecordApiClient({
        ...client,
        whoami: async () => ({
          user: { id: 'user-a' },
          activeSpaceId: 'space-a',
          personalSpaceId: 'space-a',
          memberships: [
            { space_id: 'space-a', slug: 'space-a', role: 'owner', permission: 'write' },
          ],
        }),
        listLifecycleChanges: async () => ({ items: [change, laterChange], nextCursor: null }),
        takeLifecycleLease: async () => ({
          epoch: change.epoch,
          leaseUntil: '2026-12-18T01:00:00.000Z',
        }),
        listLifecycleResources: async () => ({ items: [tree], nextCursor: null }),
        listLifecycleClaims: async () => ({ items: claims, nextCursor: null }),
        listLifecycleAttempts: async () => ({
          items: [{ stage: 'provision', status: 'done', attempt: 1 } as LifecycleAttemptRecord],
          nextCursor: null,
        }),
        writeLifecycleAttempt: async () => ({}) as never,
        writeLifecycleResourceIntent: async () => tree,
        writeLifecycleResourceObservation: async () => tree,
        takeLifecycleClaim: async () => {
          throw new Error('take claim failed')
        },
      })

      await expect(openLandingTree(source)).rejects.toThrow(
        failure === 'live-claim-refusal' ? 'live attempt claim' : 'take claim failed',
      )
      expect(existsSync(identity.path)).toBeTrue()
      expect(existsSync(laterIdentity.path)).toBeFalse()
    } finally {
      liveLease?.release()
      if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
      else process.env.CLAUDE_CODE_SESSION_ID = priorSession
      removeGitRepository(identity.path)
      removeGitRepository(repository)
    }
  },
)

test('tree open reuses the override change and releases its port block on removal', async () => {
  const repository = gitRepository('landing-override-twice')
  const projectName = `landing-override-twice-${crypto.randomUUID()}`
  const projectId = addProject(projectName, repository)
  const branchTemplate = '{key}-orch-{id}'
  const recipePath = `${PLATFORM_SLUG}.jsonc`
  writeFileSync(
    join(repository, recipePath),
    JSON.stringify({
      worktree: {
        allocate: { ports: ['web', 'api'] },
        create: [
          {
            name: 'record launch seed',
            run: {
              command: 'bun',
              args: [
                '-e',
                'await Bun.write(process.argv[1], process.argv[2])',
                '{path}/launch-seed',
                '{seed}',
              ],
            },
          },
        ],
      },
    }),
  )
  git(repository, 'add', recipePath)
  git(repository, 'commit', '-m', 'tracked recipe fixture')
  git(repository, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  const originalChange: KeyedLifecycleChangeRecord = {
    id: newRecordId(),
    projectId,
    taskKey: 'DEV-2928',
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
    epoch: 1,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  }
  const overrideChange = { ...originalChange, id: newRecordId(), attempt: 2, epoch: 2 }
  const overrideIdentity = treeIdentity(overrideChange, { path: repository, branchTemplate })
  const runBranch = 'legacy-run-branch'
  const source = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'ok',
    repo: projectName,
    projectRecordId: projectId,
  })
  const priorSession = process.env.CLAUDE_CODE_SESSION_ID
  const changes = [originalChange]
  const resources = new Map<string, LifecycleResourceRecord>()
  const processes = spyOn(processInventory, 'processWorkingDirectories').mockReturnValue({
    values: new Map(),
    error: null,
  })
  const processTable = spyOn(processInventory, 'processTableSnapshot').mockReturnValue({
    facts: [],
    error: null,
  })
  try {
    process.env.CLAUDE_CODE_SESSION_ID = 'landing-override-twice'
    db()
      .query('UPDATE project SET settings=? WHERE record_id=?')
      .run(
        JSON.stringify({
          trunk: 'main',
          space: 'space-a',
          worktree: { branch: branchTemplate, recipePath },
        }),
        projectId,
      )
    db()
      .query(
        'UPDATE run SET cwd=?,launch_cwd=?,launch_key=?,branch=?,base_commit=? WHERE record_id=?',
      )
      .run(
        repository,
        repository,
        'DEV-2928',
        runBranch,
        git(repository, 'rev-parse', 'HEAD'),
        source,
      )
    git(repository, 'branch', runBranch, 'HEAD')

    const client = createMemoryRecordApiClient()
    const attempts = new Map<number, LifecycleAttemptRecord>()
    installRecordApiClient({
      ...client,
      whoami: async () => ({
        user: { id: 'user-a' },
        activeSpaceId: 'space-a',
        personalSpaceId: 'space-a',
        memberships: [{ space_id: 'space-a', slug: 'space-a', role: 'owner', permission: 'write' }],
      }),
      listLifecycleChanges: async ({ projectId }) => ({
        items: changes.filter((change) => change.projectId === projectId),
        nextCursor: null,
      }),
      openLifecycleChange: async () => {
        changes.push(overrideChange)
        return overrideChange
      },
      takeLifecycleLease: async (id) => ({
        epoch: id === overrideChange.id ? overrideChange.epoch : originalChange.epoch,
        leaseUntil: '2026-12-19T01:00:00.000Z',
      }),
      releaseLifecycleLease: async () => ({ released: true }),
      listLifecycleResources: async (input) => ({
        items: [...resources.values()].filter((resource) => resource.changeId === input.changeId),
        nextCursor: null,
      }),
      listLifecycleClaims: async () => ({ items: [], nextCursor: null }),
      listLifecycleAttempts: async () => ({ items: [...attempts.values()], nextCursor: null }),
      writeLifecycleAttempt: async (changeId, input) => {
        const attempt = {
          ...input,
          changeId: changeId,
          id: newRecordId(),
          createdAt: overrideChange.createdAt,
          updatedAt: overrideChange.updatedAt,
        } as LifecycleAttemptRecord
        attempts.set(input.attempt, attempt)
        return attempt
      },
      writeLifecycleResourceIntent: async (changeId, input) => {
        const existing = [...resources.values()].find(
          (resource) => resource.changeId === changeId && resource.kind === input.kind,
        )
        if (existing) return existing
        const resource = {
          id: newRecordId(),
          changeId,
          parentId: input.parentId ?? null,
          name: input.name ?? null,
          machine: input.machine,
          kind: input.kind,
          path: input.path ?? null,
          branch: input.branch ?? null,
          desired: input.desired,
          observed: input.observed,
          observedAt: null,
          epoch: input.epoch,
          undo: input.undo ?? null,
          createdAt: overrideChange.createdAt,
          updatedAt: overrideChange.updatedAt,
        } satisfies LifecycleResourceRecord
        resources.set(resource.id, resource)
        return resource
      },
      writeLifecycleResourceObservation: async (id, input) => {
        const resource = resources.get(id)!
        const updated = {
          ...resource,
          desired: input.desired ?? resource.desired,
          observed: input.observed,
          epoch: input.epoch,
          undo: input.undo ?? resource.undo,
        }
        resources.set(id, updated)
        return updated
      },
      takeLifecycleClaim: async (resourceId, input) => ({
        id: newRecordId(),
        resourceId,
        holderKind: input.holderKind,
        holderId: input.holderId,
        machine: input.machine,
        liveUntil: input.liveUntil ?? null,
        createdAt: overrideChange.createdAt,
        clearedAt: null,
      }),
      clearLifecycleClaim: async () => ({}) as never,
    })

    const first = await openLandingTree(source, '--bundle=minimal')
    expect(
      db()
        .query(`SELECT provisioning_kind, provisioning_ms, provisioning_outcome
                FROM run WHERE project_record_id=? AND job=? AND worktree=?`)
        .get(projectId, LANDING_TREE_JOB, first.path),
    ).toEqual({
      provisioning_kind: 'writer',
      provisioning_ms: expect.any(Number),
      provisioning_outcome: 'ok',
    })
    expect(first.branch).toBe(runBranch)
    expect(readFileSync(join(first.path, 'launch-seed'), 'utf8')).toBe('--bundle=minimal')
    const second = await openLandingTree(source)

    expect(second.branch).toBe(runBranch)
    expect(changes).toHaveLength(2)
    expect([...resources.values()].find((resource) => resource.kind === 'tree')?.branch).toBe(
      runBranch,
    )
    const portClaim = () =>
      db()
        .query(
          "SELECT allocation_key, identity FROM resource_claim WHERE project_record_id=? AND kind='port' AND state='claimed'",
        )
        .all(projectId)
    expect(portClaim()).toEqual([
      {
        allocation_key: expect.stringMatching(/^ports:\d+$/),
        identity: expect.stringContaining(`"size":${PORT_BLOCK_SIZE}`),
      },
    ])
    unlinkSync(join(first.path, 'launch-seed'))
    const restoreAuthority = useHostedRecordFixture()
    try {
      await removeHookTree(first.path)
    } finally {
      restoreAuthority()
    }
    expect(existsSync(first.path)).toBeFalse()
    expect(portClaim()).toEqual([])
  } finally {
    processTable.mockRestore()
    processes.mockRestore()
    installRecordApiClient(null)
    if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
    else process.env.CLAUDE_CODE_SESSION_ID = priorSession
    removeGitRepository(overrideIdentity.path)
    removeGitRepository(repository)
  }
})

test('a createChangeTree failure tagged treeCreated releases the failed landing tree', async () => {
  const change: KeyedLifecycleChangeRecord = {
    id: newRecordId(),
    projectId: newRecordId(),
    taskKey: 'DEV-2928',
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
    epoch: 1,
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
  }
  const identity = treeIdentity(change, { path: '/project' })
  const resource = {
    id: newRecordId(),
    changeId: change.id,
    parentId: null,
    name: null,
    machine: 'machine',
    kind: 'tree',
    path: identity.path,
    branch: identity.branch,
    desired: 'present',
    observed: 'unknown',
    observedAt: null,
    epoch: 1,
    undo: null,
    createdAt: change.createdAt,
    updatedAt: change.updatedAt,
  } satisfies LifecycleResourceRecord
  let present = false
  const ports: ChangeTreeCreatePorts = {
    startProvisioningMeasurement: () => () => {},
    readAttempts: async () => [],
    writeAttempt: async () => {},
    recordIntent: async () => resource,
    recordObservation: async () => resource,
    resolveBase: async () => ({ base: 'main' }),
    inspect: async () =>
      present ? { branch: identity.branch, locked: true, lockReason: identity.lockReason } : null,
    withCreateLock: (run) => run(),
    add: () => {
      present = true
    },
    observeBranch: () => ({ tip: null, checkedOut: false }),
    deleteBranch: () => {},
    attach: () => {},
    pathExists: () => present,
    clearMissingRegistration: () => {},
    archiveLeftover: () => {},
    reattach: () => {},
    readChildren: async () => [],
    releaseHolders: async () => [],
    acceptsTreeRemove: () => false,
    terminalOwner: () => null,
    attemptAlive: () => false,
    undo: async () => {},
    removeCreated: () => {},
    relock: () => {},
    provision: async () => {
      throw new Error('provision failed')
    },
    sleep: async () => {},
  }
  let failure: unknown
  try {
    await createChangeTree({
      change,
      identity,
      session: 'session',
      machine: 'machine',
      existingBranch: false,
      ports,
    })
  } catch (error) {
    failure = error
  }
  const releases: boolean[] = []
  await releaseFailedLandingTreeAfterError(
    'run-id',
    false,
    failure,
    async (_runId, treeCreated) => {
      releases.push(treeCreated === true)
      return []
    },
  )
  expect(releases).toEqual([true])
})

test.each(['landing-tree', 'hook-tree'])(
  'tree remove settles an absent %s run found by its durable claim',
  async (job) => {
    const id = addRun({ agent: '(architect)', job, status: 'ok' })
    const missing = `/no-such-${job}-${id}`
    db()
      .query(
        `INSERT INTO resource_claim
         (record_id, root_run_record_id,run_record_id,kind,allocation_key,state,claimed_at)
         VALUES ('${newRecordId()}', ?,?,'worktree',?,'claimed',?)`,
      )
      .run(id, id, missing, '2026-09-23T00:00:00.000Z')

    await removeHookTree(missing)

    expect(db().query('SELECT close_out_outcome FROM run WHERE record_id=?').get(id)).toEqual({
      close_out_outcome: 'absent',
    })
    expect(
      db()
        .query("SELECT state FROM resource_claim WHERE root_run_record_id=? AND kind='worktree'")
        .get(id),
    ).toEqual({ state: 'absent' })
  },
)

// Note 3232: tree open and run close-out answered one tree differently and named each other.
test('tree open hands back a terminal run tree an open cursor names and reports close-out reason', async () => {
  const repository = gitRepository('landing-terminal-cursor')
  const projectName = `landing-terminal-cursor-${crypto.randomUUID()}`
  const projectId = addProject(projectName, repository)
  const branch = 'DEV-2954-terminal-cursor'
  const treePath = `${repository}-tree`
  const run = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'ok',
    repo: projectName,
    projectRecordId: projectId,
  })
  try {
    git(repository, 'branch', branch, 'HEAD')
    git(repository, 'worktree', 'add', treePath, branch)
    db()
      .query('UPDATE run SET cwd=?,launch_cwd=?,branch=?,worktree=? WHERE record_id=?')
      .run(repository, repository, branch, treePath, run)
    const cursor = addOpenCursorWorktree(db(), { project: projectName, worktree: treePath })

    const opened = await openLandingTree(run)
    const closeOut = closeOutKeepTreeDecision(
      run,
      treePath,
      'terminal',
      await openCursorWorktrees(),
    )

    expect(opened.path).toBe(treePath)
    expect(opened.branch).toBe(branch)
    const reason = `cursor-names-tree: ship-task workflow cursor ${cursor} names this tree; run ${run} owns this tree`
    expect(opened.warning).toContain(reason)
    expect(closeOut.hold.held).toBeTrue()
    expect(closeOut.hold.held && closeOut.hold.reason).toContain(reason)
    expect(opened.warning).not.toContain('run close-out')
    // The sequence of note 3232 ends: a second open answers the same, no verb names the other.
    expect((await openLandingTree(run)).path).toBe(treePath)
  } finally {
    removeGitRepository(treePath)
    removeGitRepository(repository)
  }
})

test('tree open still refuses a terminal run tree no cursor or live run names', async () => {
  const repository = gitRepository('landing-terminal-unnamed')
  const projectName = `landing-terminal-unnamed-${crypto.randomUUID()}`
  const projectId = addProject(projectName, repository)
  const branch = 'DEV-2954-terminal-unnamed'
  const treePath = `${repository}-tree`
  const run = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'ok',
    repo: projectName,
    projectRecordId: projectId,
  })
  try {
    git(repository, 'branch', branch, 'HEAD')
    git(repository, 'worktree', 'add', treePath, branch)
    db()
      .query('UPDATE run SET cwd=?,launch_cwd=?,branch=?,worktree=? WHERE record_id=?')
      .run(repository, repository, branch, treePath, run)

    await expect(openLandingTree(run)).rejects.toThrow(`run ${PLATFORM_SLUG} run close-out ${run}`)
  } finally {
    removeGitRepository(treePath)
    removeGitRepository(repository)
  }
})

test('tree open keeps a terminal run tree a live turn on the same chain still uses', async () => {
  const repository = gitRepository('landing-terminal-own-chain')
  const projectName = `landing-terminal-own-chain-${crypto.randomUUID()}`
  const projectId = addProject(projectName, repository)
  const branch = 'DEV-2954-own-chain'
  const treePath = `${repository}-tree`
  const run = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'ok',
    repo: projectName,
    projectRecordId: projectId,
  })
  const turn = addRun({ agent: 'codex', job: 'implement', status: 'running', repo: projectName })
  try {
    git(repository, 'branch', branch, 'HEAD')
    git(repository, 'worktree', 'add', treePath, branch)
    db()
      .query('UPDATE run SET cwd=?,launch_cwd=?,branch=?,worktree=? WHERE record_id=?')
      .run(repository, repository, branch, treePath, run)
    db()
      .query('UPDATE run SET parent_run_record_id=?,turn=0,worktree=? WHERE record_id=?')
      .run(run, treePath, turn)

    const opened = await openLandingTree(run)

    expect(opened.path).toBe(treePath)
    expect(opened.warning).toContain(`run ${turn} is live on this tree`)
  } finally {
    removeGitRepository(treePath)
    removeGitRepository(repository)
  }
})

function installLandingRecoveryRecord(projectId: string) {
  const now = new Date().toISOString()
  const change: KeyedLifecycleChangeRecord = {
    id: newRecordId(),
    projectId,
    taskKey: 'DEV-3073',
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
    epoch: 1,
    createdAt: now,
    updatedAt: now,
  }
  let tree: LifecycleResourceRecord | null = null
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'space-a',
      personalSpaceId: 'space-a',
      memberships: [{ space_id: 'space-a', slug: 'space-a', role: 'owner', permission: 'write' }],
    }),
    listLifecycleChanges: async () => ({ items: [], nextCursor: null }),
    openLifecycleChange: async () => change,
    takeLifecycleLease: async () => ({ epoch: 1, leaseUntil: now }),
    listLifecycleAttempts: async () => ({ items: [], nextCursor: null }),
    listLifecycleResources: async () => ({ items: tree ? [tree] : [], nextCursor: null }),
    listLifecycleClaims: async () => ({ items: [], nextCursor: null }),
    writeLifecycleAttempt: async () => ({}) as never,
    writeLifecycleResourceIntent: async (changeId, input) => {
      tree = {
        id: newRecordId(),
        changeId,
        parentId: null,
        name: null,
        machine: input.machine,
        kind: input.kind,
        path: input.path ?? null,
        branch: input.branch ?? null,
        desired: input.desired,
        observed: input.observed,
        epoch: input.epoch,
        observedAt: null,
        undo: null,
        createdAt: now,
        updatedAt: now,
      }
      return tree
    },
    writeLifecycleResourceObservation: async (_id, input) => {
      tree = { ...tree!, observed: input.observed, desired: input.desired ?? tree!.desired }
      return tree
    },
    takeLifecycleClaim: async (resourceId, input) => ({
      id: newRecordId(),
      resourceId,
      holderKind: input.holderKind,
      holderId: input.holderId,
      machine: input.machine,
      liveUntil: input.liveUntil ?? null,
      createdAt: now,
      clearedAt: null,
    }),
    clearLifecycleClaim: async () => ({}) as never,
  })
}

function restoreLandingTestSession(priorSession: string | undefined) {
  if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
  else process.env.CLAUDE_CODE_SESSION_ID = priorSession
}

test.each([
  'ahead',
  'pushed newer',
  'recorded newer',
  'template refusal',
  'offline',
  'never pushed',
] as const)('tree open recovers a missing local branch with origin %s', async (scenario) => {
  const repository = gitRepository('resume-origin')
  const origin = mkdtempSync(join(tmpdir(), 'resume-remote-'))
  const branch = 'DEV-3073-reopen'
  const projectName = `resume-origin-${newRecordId()}`
  const projectId = addProject(projectName, repository)
  const run = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'ok',
    repo: projectName,
    projectRecordId: projectId,
  })
  const priorSession = process.env.CLAUDE_CODE_SESSION_ID
  process.env.CLAUDE_CODE_SESSION_ID = 'landing-recovery-test'
  db()
    .query('UPDATE project SET settings=? WHERE record_id=?')
    .run(JSON.stringify({ trunk: 'main', space: 'space-a' }), projectId)
  installLandingRecoveryRecord(projectId)
  const stderr = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const common = git(repository, 'rev-parse', 'HEAD')
    const diverged =
      scenario === 'pushed newer' ||
      scenario === 'recorded newer' ||
      scenario === 'template refusal'
    if (diverged) {
      const date = scenario === 'pushed newer' ? '2001-01-01T00:00:00Z' : '2003-01-01T00:00:00Z'
      git(
        repository,
        '-c',
        `alias.fixture=!GIT_COMMITTER_DATE=${date} git commit --allow-empty -qm recorded`,
        'fixture',
      )
    }
    const recorded = git(repository, 'rev-parse', 'HEAD')
    if (diverged) git(repository, 'reset', '--hard', common)
    git(
      repository,
      '-c',
      'alias.fixture=!GIT_COMMITTER_DATE=2002-01-01T00:00:00Z git commit --allow-empty -qm pushed',
      'fixture',
    )
    const pushed = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'clone', '--bare', '--shared', repository, origin)
    git(repository, 'remote', 'add', 'origin', origin)
    if (scenario !== 'never pushed') git(origin, 'branch', branch, pushed)
    if (scenario !== 'ahead' && scenario !== 'template refusal')
      git(repository, 'update-ref', `refs/remotes/origin/${branch}`, pushed)
    if (scenario === 'offline') removeGitRepository(origin)

    db()
      .query(
        'UPDATE run SET cwd=?,launch_cwd=?,branch=?,branch_kept=?,branch_kept_tip=?,launch_key=? WHERE record_id=?',
      )
      .run(repository, repository, branch, branch, recorded, 'DEV-3073', run)

    if (scenario === 'template refusal') {
      db()
        .query('UPDATE project SET settings=? WHERE record_id=?')
        .run(
          JSON.stringify({ trunk: 'main', space: 'space-a', worktree: { create: 'true' } }),
          projectId,
        )
      const refs = git(repository, 'show-ref')
      await expect(openLandingTree(run)).rejects.toThrow('use a tracked recipe')
      expect(git(repository, 'show-ref')).toBe(refs)
      return
    }
    if (scenario === 'recorded newer') {
      await expect(openLandingTree(run)).rejects.toThrow(
        `git branch ${branch} ${recorded} or git branch ${branch} ${pushed}`,
      )
      return
    }
    const opened = await openLandingTree(run)
    const expected = scenario === 'never pushed' ? recorded : pushed
    expect(opened.tip).toBe(expected)
    expect(git(opened.path, 'rev-parse', 'HEAD')).toBe(expected)
    expect(db().query('SELECT base_commit FROM run WHERE worktree=?').get(opened.path)).toEqual({
      base_commit: expected,
    })
    if (scenario === 'pushed newer') expect(stderr.mock.calls.flat().join('\n')).toContain(recorded)
    if (scenario === 'offline') {
      expect(stderr).toHaveBeenCalledTimes(1)
      expect(stderr.mock.calls.flat().join('\n')).toContain('last fetched')
    }
    if (scenario === 'never pushed') expect(stderr).not.toHaveBeenCalled()
  } finally {
    stderr.mockRestore()
    installRecordApiClient(null)
    restoreLandingTestSession(priorSession)
    removeGitRepository(repository)
    removeGitRepository(origin)
  }
})

test.each(['project', 'space', 'membership', 'key', 'template'] as const)(
  'tree open refuses missing %s before reserving a landing row',
  async (missing) => {
    const repository = gitRepository('landing-admission')
    const branch = 'DEV-3086-admission'
    const project = `landing-admission-${newRecordId()}`
    const projectId = missing === 'project' ? null : addProject(project, repository)
    const run = addRun({
      agent: 'codex',
      job: 'implement',
      status: 'ok',
      projectRecordId: projectId ?? undefined,
    })
    try {
      git(repository, 'branch', branch, 'HEAD')
      db()
        .query('UPDATE run SET cwd=?,launch_cwd=?,branch=?,launch_key=? WHERE record_id=?')
        .run(repository, repository, branch, missing === 'key' ? null : 'DEV-3086', run)
      if (projectId) {
        db()
          .query('UPDATE project SET settings=? WHERE record_id=?')
          .run(
            JSON.stringify({
              trunk: 'main',
              space:
                missing === 'space' ? undefined : missing === 'membership' ? 'other' : 'space-a',
              worktree: missing === 'template' ? { create: 'true' } : undefined,
            }),
            projectId,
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
      })
      const rows = db().query('SELECT count(*) AS total FROM run').get()
      const refs = git(repository, 'show-ref')
      const trees = git(repository, 'worktree', 'list', '--porcelain')
      const remedy = {
        project: 'project add',
        space: 'project set',
        membership: 'record space invitations',
        key: `run start implement --key <KEY> --base ${branch} --repo ${project}`,
        template: 'use a tracked recipe',
      }[missing]
      await expect(openLandingTree(run)).rejects.toThrow(
        new RegExp(`tree.legacy-path-retired.*${remedy}`),
      )
      expect(db().query('SELECT count(*) AS total FROM run').get()).toEqual(rows)
      expect(git(repository, 'show-ref')).toEqual(refs)
      expect(git(repository, 'worktree', 'list', '--porcelain')).toEqual(trees)
    } finally {
      installRecordApiClient(null)
      removeGitRepository(repository)
    }
  },
)
