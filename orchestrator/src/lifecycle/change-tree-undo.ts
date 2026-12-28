// concern: recipe and hosted child teardown for a change tree

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { teardownChangeTreeChildren } from '../worktree/worktree-remove.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import { teardownHostedChangeTreeChildren } from './change-tree-teardown.ts'

export async function undoChangeTree(
  input: Parameters<typeof teardownHostedChangeTreeChildren>[0] & {
    worktree: Worktree
    changeId: string
    runRecipe: boolean
  },
): Promise<void> {
  if (input.runRecipe) {
    const recipe = teardownChangeTreeChildren({
      worktree: input.worktree,
      changeId: input.changeId,
      hosted: input.children.length > 0,
      treeId: input.children.length ? undefined : input.treeId,
    })
    if (!recipe.ok)
      throw new Error(
        `keep(tree recipe: ${recipe.step}: ${recipe.detail}); retry ${PLATFORM_SLUG} change reconcile`,
      )
  }
  const result = await teardownHostedChangeTreeChildren(input)
  if (!result.ok)
    throw new Error(
      `child compensation failed for ${result.child.kind} ${result.child.name ?? '(unnamed)'} at ${result.step}: ${result.detail}; retry ${PLATFORM_SLUG} change reconcile`,
    )
}
