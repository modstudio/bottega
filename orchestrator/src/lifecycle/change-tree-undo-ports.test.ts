import { expect, spyOn, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleAttemptRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import {
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import * as trackedRecipe from '../recipe/tracked-recipe.ts'
import { ORCH_RUN_MARKER } from '../worktree/worktree-attribution.ts'
import { undoSetup } from './change-tree-undo-ports.ts'
import type { LifecycleService } from './lifecycle-service.ts'

test.each([true, false])(
  'snapshotless recovery checks the tree base for pre steps (%s)',
  async (hasPre) => {
    const repoRoot = gitRepository('snapshotless-change-tree')
    const path = `${repoRoot}-tree`
    try {
      const recipePath = `${PLATFORM_SLUG}.jsonc`
      writeFileSync(
        join(repoRoot, recipePath),
        JSON.stringify({
          worktree: {
            create: [],
            ...(hasPre
              ? { pre: [{ name: 'outside tree', run: { command: 'true', args: [] } }] }
              : {}),
          },
        }),
      )
      git(repoRoot, 'add', recipePath)
      git(repoRoot, 'commit', '-m', 'record base recipe')
      const base = git(repoRoot, 'rev-parse', 'HEAD')
      git(repoRoot, 'worktree', 'add', '-b', 'fixture', path)
      // Recovery consults the checked-out tree's base independently of the main checkout.
      writeFileSync(join(repoRoot, recipePath), JSON.stringify({ worktree: { create: [] } }))
      git(repoRoot, 'add', recipePath)
      git(repoRoot, 'commit', '--allow-empty', '-m', 'advance trunk')
      const released: string[] = []
      const treeId = crypto.randomUUID()
      const service = {
        resources: async () => [
          { id: 'port', parentId: treeId, kind: 'ports', observed: 'unknown' },
        ],
        writeResourceObservation: async (id: string) => {
          released.push(id)
        },
      } as unknown as LifecycleService
      const undo = undoSetup({
        service,
        destination: { destinationSpaceId: 'space' },
        runId: crypto.randomUUID(),
        previous: {
          status: 'running',
          idempotencyKey: crypto.randomUUID(),
        } as LifecycleAttemptRecord,
        worktree: { repoRoot, path, branch: 'fixture', base },
        ownerSession: 'session',
        resource: {
          id: treeId,
          epoch: 1,
          machine: 'machine',
          changeId: crypto.randomUUID(),
        } as LifecycleResourceRecord,
        tool: { recipePath },
        projectName: 'fixture',
      })
      if (hasPre) {
        await expect(undo).rejects.toThrow('no recipe snapshot')
        expect(released).toEqual([])
      } else {
        await undo
        expect(released).toEqual(['port'])
      }
    } finally {
      removeGitRepository(path)
      removeGitRepository(repoRoot)
    }
  },
)

test('an interrupted undo retries the setup owned by the marker run', async () => {
  const repoRoot = gitRepository('retry-change-tree-undo')
  const path = `${repoRoot}-tree`
  const teardown = spyOn(trackedRecipe, 'teardownTrackedRecipe')
    .mockReturnValueOnce({ removed: false, detail: 'undo interrupted' })
    .mockReturnValue({ removed: true, detail: 'undone' })
  try {
    const base = git(repoRoot, 'rev-parse', 'HEAD')
    git(repoRoot, 'worktree', 'add', '-b', 'fixture', path)
    const owner = addRun({ agent: 'codex', job: 'implement' })
    const retry = addRun({ agent: 'codex', job: 'implement' })
    db()
      .query('UPDATE run SET worktree=?, recipe_snapshot=? WHERE record_id=?')
      .run(path, JSON.stringify({ recipe: { create: [] } }), owner)
    db().query('UPDATE run SET worktree=? WHERE record_id=?').run(path, retry)
    writeFileSync(join(path, ORCH_RUN_MARKER), `${owner}\n${path}\nsource: recipe\n`)
    const undo = (idempotencyKey: string) =>
      undoSetup({
        service: { resources: async () => [] } as unknown as LifecycleService,
        destination: { destinationSpaceId: 'space' },
        runId: retry,
        previous: { status: 'running', idempotencyKey } as LifecycleAttemptRecord,
        worktree: { repoRoot, path, branch: 'fixture', base },
        resource: {
          id: crypto.randomUUID(),
          changeId: crypto.randomUUID(),
        } as LifecycleResourceRecord,
        ownerSession: 'session',
        tool: { recipePath: 'recipe.jsonc' },
        projectName: 'fixture',
      })
    await expect(undo(owner)).rejects.toThrow('undo interrupted')
    await expect(undo(retry)).resolves.toBeUndefined()
    expect(teardown.mock.calls.map(([input]) => input.runId)).toEqual([owner, owner])
  } finally {
    teardown.mockRestore()
    removeGitRepository(path)
    removeGitRepository(repoRoot)
  }
})
