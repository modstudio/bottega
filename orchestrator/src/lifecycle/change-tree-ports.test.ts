import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { gitAt } from '../../../shared/git.ts'
import type {
  LifecycleChangeRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import type { WorktreeTool } from '../project/projects.ts'
import type { RecipeSnapshot } from '../recipe/tracked-recipe-types.ts'
import { RecordApiRequestError } from '../record/record-api-client-response.ts'
import { type ChangeTreeWorktreeState, changeTreeCreatePorts } from './change-tree-ports.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import { treeIdentity } from './tree-identity.ts'

test.each(['ok', 'failed'] as const)(
  'change tree ports write a writer measurement with outcome %s',
  (outcome) => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'change-tree-measurement-'))
    const root = addRun({ agent: 'codex', job: 'implement' })
    const runId = addRun({ agent: 'codex', job: 'implement', parent: root, turn: 2 })
    const change: LifecycleChangeRecord & { taskKey: string } = {
      id: crypto.randomUUID(),
      projectId: crypto.randomUUID(),
      taskKey: 'DEV-3062',
      attempt: 1,
      mode: 'default',
      number: null,
      kind: null,
      currentAt: null,
      currentStage: null,
      outcome: null,
      ownerSession: 'session',
      ownerMachine: 'machine',
      leaseUntil: '2026-12-27T20:00:00.000Z',
      epoch: 1,
      createdAt: '2026-12-27T19:00:00.000Z',
      updatedAt: '2026-12-27T19:00:00.000Z',
    }
    const identity = treeIdentity(change, { path: repoRoot })
    const state: ChangeTreeWorktreeState = { worktree: null }
    try {
      const ports = changeTreeCreatePorts({
        seed: undefined,
        startMainStack: () => {},
        projectName: 'fixture',
        repoRoot,
        runId,
        tool: null,
        change,
        ownerSession: 'session',
        destination: {} as Parameters<LifecycleService['attempts']>[1],
        service: {} as LifecycleService,
        identity,
        state,
        resolveBase: async () => ({ base: 'base' }),
        fallbackBase: () => 'base',
        record: () => {},
        recordRecipeResource: () => {},
        claimRecipePort: () => 1,
      })
      const finish = ports.startProvisioningMeasurement()
      if (outcome === 'ok') {
        const snapshot: RecipeSnapshot = {
          source: { path: `${PLATFORM_SLUG}.jsonc`, commit: 'base' },
          recipe: { create: [], provision: [{ path: 'declared-cache', method: 'clone' }] },
        }
        db()
          .query('UPDATE run SET recipe_snapshot=? WHERE record_id=?')
          .run(JSON.stringify(snapshot), root)
        mkdirSync(join(identity.path, 'declared-cache'), { recursive: true })
        state.worktree = { path: identity.path, branch: identity.branch, base: 'base', repoRoot }
      }

      finish(outcome)

      expect(
        db()
          .query(`SELECT provisioning_kind, provisioning_ms, provisioning_outcome,
                          provisioning_host_load, provisioning_entry_roots
                    FROM run WHERE record_id=?`)
          .get(runId),
      ).toEqual({
        provisioning_kind: 'writer',
        provisioning_ms: expect.any(Number),
        provisioning_outcome: outcome,
        provisioning_host_load: expect.any(String),
        provisioning_entry_roots: outcome === 'ok' ? '["declared-cache"]' : null,
      })
    } finally {
      rmSync(repoRoot, { recursive: true, force: true })
    }
  },
)

test.each([
  ['tracked', { recipePath: `${PLATFORM_SLUG}.jsonc` }],
  ['built-in', null],
] as const)(
  'a %s change tree stops before provisioning when the main stack fails',
  async (_name, tool) => {
    const failure = new Error('main stack start failed')
    let provisioned = false
    const change: LifecycleChangeRecord & { taskKey: string } = {
      id: crypto.randomUUID(),
      projectId: crypto.randomUUID(),
      taskKey: 'DEV-3056',
      attempt: 1,
      mode: 'default',
      number: null,
      kind: null,
      currentAt: null,
      currentStage: null,
      outcome: null,
      ownerSession: 'session',
      ownerMachine: 'machine',
      leaseUntil: '2026-12-27T20:00:00.000Z',
      epoch: 1,
      createdAt: '2026-12-27T19:00:00.000Z',
      updatedAt: '2026-12-27T19:00:00.000Z',
    }
    const identity = treeIdentity(change, { path: '/repo' })
    const worktree = {
      path: identity.path,
      branch: identity.branch,
      base: 'base',
      repoRoot: '/repo',
      source: 'recipe' as const,
      mintedBranch: identity.branch,
    }
    const ports = changeTreeCreatePorts({
      seed: '--bundle=minimal',
      startMainStack: () => {
        throw failure
      },
      projectName: 'fixture',
      repoRoot: '/repo',
      runId: 'run',
      tool,
      change,
      ownerSession: 'session',
      destination: {} as Parameters<LifecycleService['attempts']>[1],
      service: {} as LifecycleService,
      identity,
      state: { worktree },
      resolveBase: async () => ({ base: 'base' }),
      fallbackBase: () => 'base',
      record: () => {
        provisioned = true
      },
      recordRecipeResource: () => {
        provisioned = true
      },
      claimRecipePort: () => {
        provisioned = true
        return 1
      },
    })

    await expect(ports.provision({} as LifecycleResourceRecord, 'setup')).rejects.toBe(failure)
    expect(provisioned).toBeFalse()
  },
)

test('change tree add reads relativePaths from the tracked recipe at base', () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'change-tree-ports-relative-paths-'))
  try {
    expect(gitAt(repoRoot, ['init']).code).toBe(0)
    const recipeDirectory = `.${PLATFORM_SLUG}`
    const recipePath = `${recipeDirectory}/worktree.jsonc`
    mkdirSync(join(repoRoot, recipeDirectory))
    writeFileSync(
      join(repoRoot, recipePath),
      JSON.stringify({ worktree: { create: [], relativePaths: true } }),
    )
    expect(gitAt(repoRoot, ['add', recipePath]).code).toBe(0)
    expect(
      gitAt(repoRoot, [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        'commit',
        '-m',
        'base',
      ]).code,
    ).toBe(0)
    const base = gitAt(repoRoot, ['rev-parse', 'HEAD']).stdout.trim()
    const change: LifecycleChangeRecord & { taskKey: string } = {
      id: crypto.randomUUID(),
      projectId: crypto.randomUUID(),
      taskKey: 'DEV-3032',
      attempt: 1,
      mode: 'default',
      number: null,
      kind: null,
      currentAt: null,
      currentStage: null,
      outcome: null,
      ownerSession: 'session',
      ownerMachine: 'machine',
      leaseUntil: '2026-12-27T20:00:00.000Z',
      epoch: 1,
      createdAt: '2026-12-27T19:00:00.000Z',
      updatedAt: '2026-12-27T19:00:00.000Z',
    }
    const identity = treeIdentity(change, {
      path: repoRoot,
      branchTemplate: '{key}-ports-{id}',
    })
    const state = { worktree: null }
    const tool: WorktreeTool = { recipePath }
    const service = {} as LifecycleService
    const ports = changeTreeCreatePorts({
      seed: undefined,
      startMainStack: () => {},
      projectName: 'fixture',
      repoRoot,
      runId: 'run',
      tool,
      change,
      ownerSession: 'session',
      destination: {} as Parameters<LifecycleService['attempts']>[1],
      service,
      identity,
      state,
      resolveBase: async () => ({ base }),
      fallbackBase: () => base,
      record: () => {},
      recordRecipeResource: () => {},
      claimRecipePort: () => 1,
    })

    ports.add({ identity, base, existingBranch: false })

    expect(readFileSync(join(identity.path, '.git'), 'utf8')).toMatch(/^gitdir: \.\.\//)
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test('change tree add reads relativePaths from an existing branch instead of base', () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'change-tree-ports-existing-branch-'))
  try {
    expect(gitAt(repoRoot, ['init']).code).toBe(0)
    const recipeDirectory = `.${PLATFORM_SLUG}`
    const recipePath = `${recipeDirectory}/worktree.jsonc`
    mkdirSync(join(repoRoot, recipeDirectory))
    writeFileSync(
      join(repoRoot, recipePath),
      JSON.stringify({ worktree: { create: [], relativePaths: false } }),
    )
    expect(gitAt(repoRoot, ['add', recipePath]).code).toBe(0)
    expect(
      gitAt(repoRoot, [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        'commit',
        '-m',
        'base',
      ]).code,
    ).toBe(0)
    const base = gitAt(repoRoot, ['rev-parse', 'HEAD']).stdout.trim()
    const change: LifecycleChangeRecord & { taskKey: string } = {
      id: crypto.randomUUID(),
      projectId: crypto.randomUUID(),
      taskKey: 'DEV-3032',
      attempt: 1,
      mode: 'default',
      number: null,
      kind: null,
      currentAt: null,
      currentStage: null,
      outcome: null,
      ownerSession: 'session',
      ownerMachine: 'machine',
      leaseUntil: '2026-12-27T20:00:00.000Z',
      epoch: 1,
      createdAt: '2026-12-27T19:00:00.000Z',
      updatedAt: '2026-12-27T19:00:00.000Z',
    }
    const identity = treeIdentity(change, {
      path: repoRoot,
      branchTemplate: '{key}-ports-{id}',
    })
    expect(gitAt(repoRoot, ['switch', '-c', identity.branch]).code).toBe(0)
    writeFileSync(
      join(repoRoot, recipePath),
      JSON.stringify({ worktree: { create: [], relativePaths: true } }),
    )
    expect(gitAt(repoRoot, ['add', recipePath]).code).toBe(0)
    expect(
      gitAt(repoRoot, [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        'commit',
        '-m',
        'relative recipe',
      ]).code,
    ).toBe(0)
    expect(gitAt(repoRoot, ['switch', '-']).code).toBe(0)
    const state = { worktree: null }
    const tool: WorktreeTool = { recipePath }
    const service = {} as LifecycleService
    const ports = changeTreeCreatePorts({
      seed: undefined,
      startMainStack: () => {},
      projectName: 'fixture',
      repoRoot,
      runId: 'run',
      tool,
      change,
      ownerSession: 'session',
      destination: {} as Parameters<LifecycleService['attempts']>[1],
      service,
      identity,
      state,
      resolveBase: async () => ({ base }),
      fallbackBase: () => base,
      record: () => {},
      recordRecipeResource: () => {},
      claimRecipePort: () => 1,
    })

    ports.add({ identity, base, existingBranch: true })

    expect(readFileSync(join(identity.path, '.git'), 'utf8')).toMatch(/^gitdir: \.\.\//)
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test('a provision winner retries its next write at the new same-session epoch', async () => {
  const runId = crypto.randomUUID()
  const change = {
    id: crypto.randomUUID(),
    epoch: 1,
    ownerMachine: 'machine',
  } as LifecycleChangeRecord
  const identity = treeIdentity(change, { path: '/repo' })
  let actualEpoch = 1
  const writes: number[] = []
  const service = {
    get: async () => ({
      ...change,
      ownerSession: 'session',
      leaseUntil: new Date(Date.now() + 60_000).toISOString(),
      epoch: actualEpoch,
    }),
    attempts: async () => [
      { status: 'running', stage: 'provision', attempt: 1, idempotencyKey: runId },
    ],
    writeAttempt: async () => ({}),
    writeResourceIntent: async (_id: string, input: { epoch: number }) => {
      writes.push(input.epoch)
      if (input.epoch !== actualEpoch)
        throw new RecordApiRequestError(
          'lifecycle write lost its lease',
          'refused',
          409,
          'lifecycle_write_fenced',
        )
      return { observed: 'unknown' }
    },
  } as unknown as LifecycleService
  const ports = changeTreeCreatePorts({
    seed: undefined,
    startMainStack: () => {},
    projectName: 'fixture',
    repoRoot: '/repo',
    runId,
    tool: null,
    change,
    ownerSession: 'session',
    destination: { destinationSpaceId: 'space' },
    service,
    identity,
    state: { worktree: null },
    resolveBase: async () => ({ base: 'base' }),
    fallbackBase: () => 'base',
    record: () => {},
    recordRecipeResource: () => {},
    claimRecipePort: () => 1,
  })
  await ports.writeAttempt({
    stage: 'provision',
    attempt: 1,
    status: 'running',
    idempotencyKey: runId,
  })
  actualEpoch = 2
  await expect(
    ports.recordIntent({
      session: 'session',
      epoch: 1,
      machine: 'machine',
      kind: 'tree',
      desired: 'present',
      observed: 'unknown',
    }),
  ).resolves.toMatchObject({ observed: 'unknown' })
  expect(writes).toEqual([1, 2])
})

test.each(['running', 'stopped', 'missing'] as const)(
  'provision attempt liveness for a %s run without a coordinator lease',
  (status) => {
    const runId =
      status === 'missing'
        ? crypto.randomUUID()
        : addRun({ agent: 'codex', job: 'implement', status })
    if (status !== 'missing')
      db().query('UPDATE run SET pid=? WHERE record_id=?').run(process.pid, runId)
    const change = {
      id: crypto.randomUUID(),
      epoch: 1,
      ownerMachine: 'machine',
    } as LifecycleChangeRecord
    const ports = changeTreeCreatePorts({
      seed: undefined,
      startMainStack: () => {},
      projectName: 'fixture',
      repoRoot: '/repo',
      runId: 'current-run',
      tool: null,
      change,
      ownerSession: 'session',
      destination: { destinationSpaceId: 'space' },
      service: {} as LifecycleService,
      identity: treeIdentity(change, { path: '/repo' }),
      state: { worktree: null },
      resolveBase: async () => ({ base: 'base' }),
      fallbackBase: () => 'base',
      record: () => {},
      recordRecipeResource: () => {},
      claimRecipePort: () => 1,
    })
    expect(ports.attemptAlive(runId)).toBe(status !== 'stopped')
  },
)
