// concern: recipe relative paths
/** Decides whether any registered project's tracked recipe sets relativePaths; the caller supplies the loader. */
import { existsSync } from 'node:fs'
import { resolvedProjectWorktreeLifecycle } from '../worktree/worktree-lifecycle.ts'
import { loadTrackedRecipe } from './recipe-loader.ts'

type RelativePathsProject = {
  path: string
  settings: { worktree?: Parameters<typeof resolvedProjectWorktreeLifecycle>[0] }
}

/** True when a registered project's tracked recipe sets relativePaths; false when none that loads does. */
export function relativePathsSet(
  projects: readonly RelativePathsProject[],
  load: typeof loadTrackedRecipe = loadTrackedRecipe,
): boolean {
  return projects.some((project) => {
    const resolution = resolvedProjectWorktreeLifecycle(
      project.settings.worktree,
      project.path,
      existsSync,
    )
    if (resolution.form !== 'tracked-recipe') return false
    const loaded = load(project.path, resolution.recipePath, resolution.source === 'inferred')
    return loaded.ok && loaded.recipe?.relativePaths === true
  })
}
