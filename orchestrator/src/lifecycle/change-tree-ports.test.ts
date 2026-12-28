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
import type { WorktreeTool } from '../project/projects.ts'
import { changeTreeCreatePorts } from './change-tree-ports.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import { treeIdentity } from './tree-identity.ts'

test.each([
  ['tracked', { recipePath: `${PLATFORM_SLUG}.jsonc` }],
  ['built-in', null],
] as const)(
  'a %s change tree stops before provisioning when the main stack fails',
  async (_name, tool) => {
    const failure = new Error('main stack start failed')
    let provisioned = false
    const change: LifecycleChangeRecord = {
      id: crypto.randomUUID(),
      projectId: crypto.randomUUID(),
      taskKey: 'DEV-3056',
      attempt: 1,
      mode: 'default',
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
      key: 'DEV-3056',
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

    await expect(ports.provision({} as LifecycleResourceRecord)).rejects.toBe(failure)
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
    const change: LifecycleChangeRecord = {
      id: crypto.randomUUID(),
      projectId: crypto.randomUUID(),
      taskKey: 'DEV-3032',
      attempt: 1,
      mode: 'default',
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
      key: 'DEV-3032',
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
    const change: LifecycleChangeRecord = {
      id: crypto.randomUUID(),
      projectId: crypto.randomUUID(),
      taskKey: 'DEV-3032',
      attempt: 1,
      mode: 'default',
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
      key: 'DEV-3032',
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
