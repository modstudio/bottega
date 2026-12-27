import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { git } from '../git/git-environment.ts'
import { provisionTrackedRecipeInExistingTree } from './tracked-recipe.ts'

test('existing-tree provisioning preserves explicit branch ownership', () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'orch-existing-tree-ownership-'))
  try {
    git(['init', '--initial-branch=main'], repoRoot)
    writeFileSync(
      join(repoRoot, `${PLATFORM_SLUG}.jsonc`),
      JSON.stringify({ worktree: { create: [] } }),
    )
    git(['add', '.'], repoRoot)
    git(
      [
        '-c',
        'user.name=Orch Test',
        '-c',
        'user.email=orch@example.invalid',
        'commit',
        '-m',
        'fixture',
      ],
      repoRoot,
    )

    const branch = 'DEV-3027-existing-tree'
    for (const [mintedBranch, expected] of [
      [branch, branch],
      [null, null],
      [undefined, null],
    ] as const) {
      const runId = addRun({ agent: 'codex', job: 'implement', status: 'running' })
      const attributed: Array<string | null | undefined> = []
      provisionTrackedRecipeInExistingTree({
        tool: { recipePath: `${PLATFORM_SLUG}.jsonc` },
        repoRoot,
        runId,
        existingBranch: branch,
        mintedBranch,
        branch,
        name: 'existing-tree',
        path: repoRoot,
        browserHost: 'localhost',
        attribute: (worktree) => attributed.push(worktree.mintedBranch),
        verify() {},
        remove: () => ({ removed: false, detail: 'unused' }),
        removeProvisioned: () => ({ removed: false, detail: 'unused' }),
      })
      expect(attributed).toEqual([expected])
    }
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})
