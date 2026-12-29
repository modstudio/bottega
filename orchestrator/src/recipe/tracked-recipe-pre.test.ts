import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { provisionTrackedRecipeInExistingTree, teardownTrackedRecipe } from './tracked-recipe.ts'

test('change provisioning records the tree and allocations before the first pre step', () => {
  const project = gitRepository('change-recipe-pre')
  const tree = join(project, 'tree')
  mkdirSync(tree)
  const recipePath = `${PLATFORM_SLUG}.jsonc`
  writeFileSync(
    join(project, recipePath),
    JSON.stringify({
      worktree: {
        pre: [
          { name: 'pre', run: { command: 'true', args: [] }, undo: { command: 'true', args: [] } },
        ],
        create: [],
      },
    }),
  )
  git(project, 'add', recipePath)
  git(project, 'commit', '-m', 'recipe')
  const runId = addRun({ agent: 'codex', job: 'implement' })
  let attributed = false
  try {
    expect(() =>
      provisionTrackedRecipeInExistingTree(
        {
          tool: { recipePath },
          repoRoot: project,
          runId,
          branch: 'fixture',
          existingBranch: 'fixture',
          name: 'tree-name',
          path: tree,
          browserHost: 'localhost',
          attribute: () => {
            attributed = true
          },
          verify: () => {},
          remove: () => ({ removed: false, detail: 'fixture' }),
          removeProvisioned: () => ({ removed: false, detail: 'fixture' }),
        },
        (item) => {
          const row = db()
            .query<{ recipe_snapshot: string | null }, [string]>(
              'SELECT recipe_snapshot FROM run WHERE record_id=?',
            )
            .get(runId)
          expect(attributed).toBeTrue()
          expect(JSON.parse(row?.recipe_snapshot ?? 'null')).toMatchObject({
            allocations: { index: expect.any(Number) },
          })
          return {
            name: item.name,
            phase: 'run',
            status: 'failed',
            exitCode: 1,
            argv: ['true'],
            detail: 'pre broke',
            durationMs: 0,
          }
        },
      ),
    ).toThrow('pre broke')
    const undone: string[] = []
    const undo = teardownTrackedRecipe(
      {
        runId,
        worktree: { path: tree, repoRoot: project, branch: 'fixture', base: 'base' },
        changeTree: true,
        remove: () => ({ removed: true, detail: 'fixture' }),
      },
      undefined,
      (item) => {
        undone.push(item.name)
        return {
          name: item.name,
          phase: 'undo',
          status: 'ok',
          exitCode: 0,
          argv: ['true'],
          detail: '',
          durationMs: 0,
        }
      },
    )
    expect(undo.removed).toBeTrue()
    expect(undone).toEqual(['pre'])
  } finally {
    removeGitRepository(project)
  }
})
