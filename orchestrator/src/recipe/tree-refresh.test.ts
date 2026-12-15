import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { missingCommitFixture, unrelatedCommitFixture } from '../../test/fixtures/missing-commit.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import type { TrackedRecipe } from './recipe-schema.ts'
import { executeTrackedRefreshSteps, type RecipeSnapshot } from './tracked-recipe.ts'
import {
  collidingRefreshPaths,
  decideMainCheckoutBranch,
  decideTreeRefresh,
  refreshCommitCounts,
  refreshInstallationMainCheckout,
  refreshStepContext,
  requireRefreshSnapshot,
  snapshotlessRefreshPlaceholder,
} from './tree-refresh.ts'

test('refresh refuses when a missing object makes the fork point unknowable', () => {
  const fixture = missingCommitFixture('tree-refresh-lineage-')
  try {
    expect(() => refreshCommitCounts(fixture.repo, fixture.other)).toThrow(
      /git merge-base HEAD[\s\S]*git fetch --all --prune/,
    )
  } finally {
    fixture.cleanup()
  }
})

test('refresh keeps unrelated histories distinct from a git failure', () => {
  const fixture = unrelatedCommitFixture('tree-refresh-unrelated-')
  try {
    expect(() => refreshCommitCounts(fixture.repo, fixture.other)).toThrow(
      'found no common ancestor',
    )
  } finally {
    fixture.cleanup()
  }
})

import { reseedLivenessRefusal, reseedSeed, reseedStep } from './tree-reseed.ts'

describe('tree refresh path collisions', () => {
  test('returns incoming paths that already exist as ignored or untracked files', () => {
    expect(
      collidingRefreshPaths({
        incomingAddedPaths: ['ignored.env', 'tracked.txt', 'untracked.txt', 'ignored.env'],
        ignoredPaths: ['ignored.env', 'unrelated-ignored.txt'],
        untrackedPaths: ['untracked.txt', 'unrelated-untracked.txt'],
      }),
    ).toEqual(['ignored.env', 'untracked.txt'])
  })

  test('allows incoming paths with no local collision', () => {
    expect(
      collidingRefreshPaths({
        incomingAddedPaths: ['new.txt'],
        ignoredPaths: ['other.env'],
        untrackedPaths: ['draft.txt'],
      }),
    ).toEqual([])
  })
})

describe('main checkout branch decision', () => {
  test('allows the registered trunk branch', () => {
    expect(decideMainCheckoutBranch('develop', 'develop')).toEqual({ action: 'refresh' })
  })

  test('refuses another branch and reports it', () => {
    expect(decideMainCheckoutBranch('feature', 'develop')).toEqual({
      action: 'refuse',
      branch: 'feature',
    })
  })

  test('refuses a detached HEAD', () => {
    expect(decideMainCheckoutBranch(null, 'develop')).toEqual({
      action: 'refuse',
      branch: null,
    })
  })
})

test('installation main refresh checks collisions and owns machine-update outcomes', () => {
  const calls: string[] = []
  expect(() =>
    refreshInstallationMainCheckout({
      refuseCollisions: () => {
        calls.push('collision-check')
        throw new Error('incoming path collision')
      },
      update: () => {
        calls.push('machine-update')
        return { exitCode: 0, output: 'must not move' }
      },
    }),
  ).toThrow('incoming path collision')
  expect(calls).toEqual(['collision-check'])

  expect(() =>
    refreshInstallationMainCheckout({
      refuseCollisions: () => {},
      update: () => ({ exitCode: 1, output: 'migration drain expired' }),
    }),
  ).toThrow('migration drain expired')
  expect(
    refreshInstallationMainCheckout({
      refuseCollisions: () => {},
      update: () => ({ exitCode: 0, output: 'moved main\nmigrated stores' }),
    }),
  ).toEqual(['moved main', 'migrated stores'])
  expect(
    refreshInstallationMainCheckout({
      refuseCollisions: () => {},
      update: () => ({ exitCode: 0, output: '' }),
    }),
  ).toEqual(['updated main checkout through machine update'])
})

describe('tree refresh decision', () => {
  test('a clean current tree stays current', () => {
    expect(decideTreeRefresh({ clean: true, ownCommits: 0, behindCommits: 0 })).toEqual({
      action: 'current',
    })
  })

  test('a clean behind tree without own commits fast-forwards', () => {
    expect(decideTreeRefresh({ clean: true, ownCommits: 0, behindCommits: 3 })).toEqual({
      action: 'fast-forward',
    })
  })

  test('a clean behind tree with own commits refuses', () => {
    expect(decideTreeRefresh({ clean: true, ownCommits: 2, behindCommits: 3 })).toEqual({
      action: 'refuse',
      reason: 'diverged',
    })
  })

  test('a dirty tree refuses', () => {
    expect(decideTreeRefresh({ clean: false, ownCommits: 0, behindCommits: 0 })).toEqual({
      action: 'refuse',
      reason: 'dirty',
    })
  })
})

describe('tree refresh recipe context', () => {
  const recipe = {
    compose: { files: ['compose.yaml'], wait: true },
    create: [],
    refresh: [
      {
        name: 'observe lifecycle',
        run: { command: 'observe', args: ['{key}', '{seed}', '{ports.web}'] },
      },
    ],
  } satisfies TrackedRecipe

  test('uses key, seed, label, base, and allocations from the recorded snapshot', () => {
    const rootRunId = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    const rootRunRecordId = db()
      .query<{ record_id: string }, [string]>('SELECT record_id FROM run WHERE record_id=?')
      .get(rootRunId)!.record_id
    const snapshot: RecipeSnapshot = {
      source: { path: 'project.jsonc', commit: 'source-base' },
      recipe,
      allocations: { index: 4, ports: { web: 21404 }, databases: {}, strings: {} },
    }
    let vars!: ReturnType<typeof refreshStepContext>['vars']
    const failure = executeTrackedRefreshSteps(
      recipe,
      refreshStepContext({
        treeRoot: '/trees/orch-42',
        main: '/projects/example',
        projectName: 'Example App',
        recipe,
        branch: 'DEV-675-tree-refresh',
        head: 'new-head',
        owner: { snapshot, key: 'DEV-675', seed: 'small', rootRunId },
        browserHost: 'localhost',
      }),
      (_step, received) => {
        vars = received.vars
        return {
          name: 'observe lifecycle',
          phase: 'run',
          status: 'ok',
          exitCode: 0,
          argv: [],
          detail: '',
          durationMs: 0,
        }
      },
    )

    expect(failure).toBeNull()
    expect(vars.key).toBe('DEV-675')
    expect(vars.seed).toBe('small')
    expect(vars.base).toBe('source-base')
    expect(vars.label).toBe(`orch.run=${rootRunRecordId}`)
    expect(vars['compose.project']).toBe(`example-app-orch-${rootRunId}`)
    expect(vars.index).toBe('4')
    expect(vars['ports.web']).toBe('21404')
  })

  test('refuses a snapshot-less refresh naming the step and lifecycle placeholder', () => {
    expect(() => requireRefreshSnapshot(recipe, false, '/trees/orch-42')).toThrow(
      'refresh step "observe lifecycle" references lifecycle placeholder {key}, but worktree /trees/orch-42 has no recorded recipe snapshot',
    )

    expect(snapshotlessRefreshPlaceholder(recipe)).toEqual({
      step: 'observe lifecycle',
      placeholder: 'key',
    })
  })
})

describe('tree reseed seed selection', () => {
  test('uses the recorded launch seed when no seed is supplied', () => {
    expect(reseedSeed(undefined, 'small', ['small', 'full'])).toBe('small')
  })

  test('refuses without a supplied or recorded seed and names the remedy and choices', () => {
    expect(() => reseedSeed(undefined, null, ['small', 'full'])).toThrow(
      `${PLATFORM_SLUG} tree reseed <seed> (recipe choices: "small", "full")`,
    )
  })

  test('refuses a recipe without a reseed hook and names the recipe key to add', () => {
    expect(() => reseedStep({ create: [] }, '.orch/worktree.jsonc')).toThrow(
      'add worktree.seeds.reseed to the recipe',
    )
  })

  test('refuses while a participant in the owning chain is live', () => {
    expect(
      reseedLivenessRefusal([
        { record_id: '41', status: 'ok' },
        { record_id: '42', status: 'asking' },
      ]),
    ).toBe(
      "run 42 is asking in this tree's owning chain; wait for it to finish or stop it before reseeding",
    )
    expect(reseedLivenessRefusal([{ record_id: '41', status: 'ok' }])).toBeNull()
  })
})
