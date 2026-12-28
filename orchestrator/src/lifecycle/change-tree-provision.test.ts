import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { gitAt } from '../../../shared/git.ts'
import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db, nowIso } from '../database/db.ts'
import { recipeSchema } from '../recipe/recipe-schema.ts'
import { claimRecipePortBlock } from '../resources/resource-claims.ts'
import { provisionTrackedChangeTree } from './change-tree-provision.ts'
import type { LifecycleService } from './lifecycle-service.ts'

const tree: LifecycleResourceRecord = {
  id: '01a28041-4421-7695-a32d-19939cef0d68',
  changeId: '01a28041-4421-7695-a32d-19939cef0d67',
  parentId: null,
  name: null,
  machine: 'machine',
  kind: 'tree',
  path: '/tree',
  branch: 'DEV-2913-work',
  desired: 'present',
  observed: 'present',
  observedAt: null,
  epoch: 1,
  undo: null,
  createdAt: '2026-12-16T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
}

test('tracked change provisioning forwards whether the change minted its branch', async () => {
  const path = mkdtempSync(join(tmpdir(), 'change-tree-marker-'))
  try {
    expect(gitAt(path, ['init']).code).toBe(0)
    for (const mintedBranch of [tree.branch!, null]) {
      const runId = addRun({ agent: 'codex', job: 'implement', status: 'running' })
      const worktree = {
        path,
        branch: tree.branch!,
        base: 'base',
        repoRoot: path,
        source: 'recipe' as const,
        mintedBranch,
      }
      await provisionTrackedChangeTree({
        seed: undefined,
        key: 'DEV-2913',
        worktree,
        tree: { ...tree, path },
        tool: { recipePath: `${PLATFORM_SLUG}.jsonc` },
        runId,
        changeId: tree.changeId,
        epoch: 1,
        ownerSession: 'session',
        destination: { destinationSpaceId: 'space' },
        service: compensationService([]),
        record: () => {},
        recordRecipeResource: () => {},
        claimRecipePort: () => 24_800,
        recipe: recipeSchema.parse({ create: [] }),
        provision: (options) => {
          expect(options.name).toBe(path.split('/').pop()!)
          expect(options.branch).toBe(tree.branch!)
          expect(options.mintedBranch).toBe(mintedBranch)
          options.attribute(worktree)
          return worktree
        },
      })

      expect(readFileSync(join(path, '.orch-run'), 'utf8')).toStartWith(`${runId}\n${path}\n`)
    }
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
})

test('tracked change provisioning forwards the launch seed and task key', async () => {
  const worktree = {
    path: '/tree',
    branch: tree.branch!,
    base: 'base',
    repoRoot: '/repo',
    source: 'recipe' as const,
    mintedBranch: tree.branch!,
  }

  await provisionTrackedChangeTree({
    seed: '--bundle=minimal',
    key: 'DEV-3056',
    worktree,
    tree,
    tool: { recipePath: `${PLATFORM_SLUG}.jsonc` },
    runId: 'run',
    changeId: tree.changeId,
    epoch: 1,
    ownerSession: 'session',
    destination: { destinationSpaceId: 'space' },
    service: compensationService([]),
    record: () => {},
    recordRecipeResource: () => {},
    claimRecipePort: () => 24_800,
    recipe: recipeSchema.parse({
      create: [
        {
          name: 'receive launch values',
          run: { command: 'observe', args: ['{seed}', '{key}'] },
        },
      ],
    }),
    provision: (options) => {
      expect(options.seed).toBe('--bundle=minimal')
      expect(options.key).toBe('DEV-3056')
      return worktree
    },
  })
})

test('tracked change provisioning records every child before leasing or creating resources', async () => {
  const recipe = recipeSchema.parse({
    allocate: {
      ports: ['web', 'api'],
      databases: {
        app: {
          engine: 'postgres',
          name: 'ignored_{index}',
          provision: { from: 'template', connection: { key: 'DATABASE_URL' } },
        },
      },
    },
    compose: { files: ['compose.yml'] },
    create: [],
  })
  const events: string[] = []
  const rows = new Map<string, LifecycleResourceRecord>()
  const service = {
    writeResourceIntent: async (_change: string, intent: Record<string, unknown>) => {
      const key = `${intent.kind}:${intent.name}`
      events.push(`intent:${key}`)
      const existing = rows.get(key)
      if (existing) return existing
      const row = {
        ...tree,
        id: `01a28041-4421-7695-a32d-19939cef0d${String(rows.size + 1).padStart(2, '0')}`,
        parentId: tree.id,
        name: String(intent.name),
        kind: intent.kind,
        observed: 'unknown',
        undo: intent.undo,
      } as LifecycleResourceRecord
      rows.set(key, row)
      return row
    },
    writeResourceObservation: async (id: string, observation: Record<string, unknown>) => {
      events.push(`observe:${id}:${observation.observed}`)
      return [...rows.values()].find((row) => row.id === id)!
    },
  } as unknown as LifecycleService
  const worktree = {
    path: '/tree',
    branch: 'DEV-2913-work',
    base: 'base',
    repoRoot: '/repo',
    source: 'recipe' as const,
    mintedBranch: 'DEV-2913-work',
  }
  await provisionTrackedChangeTree({
    seed: undefined,
    key: 'DEV-2913',
    worktree,
    tree,
    tool: { recipePath: `${PLATFORM_SLUG}.jsonc` },
    runId: 'run',
    changeId: tree.changeId,
    epoch: 1,
    ownerSession: 'session',
    destination: { destinationSpaceId: 'space' },
    service,
    record: () => {},
    recordRecipeResource: () => {},
    claimRecipePort: (request) => {
      events.push(`lease:${request?.block?.label}`)
      return 21_000
    },
    recipe,
    probe: () => true,
    provision: (options) => {
      events.push('provision')
      expect(options.composeProjectName).toBe('t_01a2804144217695a32d19939cef0d68')
      return worktree
    },
  })

  expect(events.slice(0, 4)).toEqual([
    'intent:ports:ports',
    'intent:compose:t_01a2804144217695a32d19939cef0d68',
    'intent:database:t_01a2804144217695a32d19939cef0d68_app',
    'lease:01a2804144217695a32d19939cef0d68',
  ])
  expect(events[4]).toBe('provision')
  expect(events.filter((event) => event.includes(':present'))).toHaveLength(3)
})

const compensatingRecipe = recipeSchema.parse({
  allocate: {
    ports: ['web'],
    databases: {
      app: {
        engine: 'postgres',
        name: 'ignored_{index}',
        provision: { from: 'template', connection: { key: 'DATABASE_URL' } },
      },
    },
  },
  compose: { files: ['compose.yml'] },
  create: [],
})

function compensationService(events: string[]): LifecycleService {
  let next = 0
  return {
    writeResourceIntent: async (_change: string, intent: Record<string, unknown>) => ({
      ...tree,
      id: `child-${++next}`,
      parentId: tree.id,
      name: String(intent.name),
      kind: intent.kind,
      observed: 'unknown',
      undo: intent.undo,
    }),
    writeResourceObservation: async (id: string, observation: Record<string, unknown>) => {
      events.push(`observe:${id}:${observation.observed}`)
      return { ...tree, id, observed: observation.observed }
    },
  } as unknown as LifecycleService
}

function claimedBlock(): { runId: string; start: number } {
  const runId = addRun({ agent: 'codex', job: 'implement', status: 'running' })
  const start = claimRecipePortBlock(db(), {
    rootRunId: runId,
    runId,
    projectId: null,
    claimedAt: nowIso(),
    band: { start: 24_800, end: 24_820 },
    label: tree.id.replaceAll('-', ''),
    probe: () => true,
  })
  return { runId, start }
}

test('failed tracked provisioning compensates hosted children without a run worktree row', async () => {
  const { runId, start } = claimedBlock()
  const events: string[] = []
  await expect(
    provisionTrackedChangeTree({
      seed: undefined,
      key: 'DEV-2913',
      worktree: {
        path: '/tree',
        branch: tree.branch!,
        base: 'base',
        repoRoot: '/repo',
        source: 'recipe',
        mintedBranch: tree.branch!,
      },
      tree,
      tool: { recipePath: `${PLATFORM_SLUG}.jsonc` },
      runId,
      changeId: tree.changeId,
      epoch: 1,
      ownerSession: 'session',
      destination: { destinationSpaceId: 'space' },
      service: compensationService(events),
      record: () => {},
      recordRecipeResource: () => {},
      claimRecipePort: () => start,
      recipe: compensatingRecipe,
      provision: () => {
        throw new Error('database create failed')
      },
      composeUndo: (child) => {
        events.push(`undo:${child.kind}`)
        return { ok: true }
      },
      databaseUndo: (child) => {
        events.push(`undo:${child.kind}`)
        return { ok: true }
      },
    }),
  ).rejects.toThrow('database create failed')
  expect(events).toEqual([
    'undo:compose',
    'observe:child-2:absent',
    'undo:database',
    'observe:child-3:absent',
    'observe:child-1:absent',
  ])
  expect(
    db().query('SELECT state FROM resource_claim WHERE allocation_key=?').get(`ports:${start}`),
  ).toEqual({ state: 'released' })
})

test('failed child undo leaves that child and every later child observed for retry', async () => {
  const { runId, start } = claimedBlock()
  const events: string[] = []
  await expect(
    provisionTrackedChangeTree({
      seed: undefined,
      key: 'DEV-2913',
      worktree: {
        path: '/tree',
        branch: tree.branch!,
        base: 'base',
        repoRoot: '/repo',
        source: 'recipe',
        mintedBranch: tree.branch!,
      },
      tree,
      tool: { recipePath: `${PLATFORM_SLUG}.jsonc` },
      runId,
      changeId: tree.changeId,
      epoch: 1,
      ownerSession: 'session',
      destination: { destinationSpaceId: 'space' },
      service: compensationService(events),
      record: () => {},
      recordRecipeResource: () => {},
      claimRecipePort: () => start,
      recipe: compensatingRecipe,
      provision: () => {
        throw new Error('database create failed')
      },
      composeUndo: () => ({ ok: true }),
      databaseUndo: () => ({ ok: false, detail: 'database is busy' }),
    }),
  ).rejects.toThrow('child compensation failed for database t_01a2804144217695a32d19939cef0d68_app')
  expect(events).toEqual(['observe:child-2:absent'])
  expect(
    db().query('SELECT state FROM resource_claim WHERE allocation_key=?').get(`ports:${start}`),
  ).toEqual({ state: 'claimed' })
})
