// concern: declared SSH tunnel subdomains
/** Reads project-owned tracked recipes and adapts their declarations into one machine-wide label set. */

import { existsSync } from 'node:fs'
import { type Project, projects } from '../project/projects.ts'
import { type LoadTrackedRecipeResult, loadTrackedRecipe } from '../recipe/recipe-loader.ts'
import { resolvedProjectWorktreeLifecycle } from '../worktree/worktree-lifecycle.ts'

export type DeclaredTunnelSubdomains = {
  subdomains: string[]
  warnings: string[]
}

type Dependencies = {
  checkoutExists(path: string): boolean
  fileExists(path: string): boolean
  loadRecipe(
    projectPath: string,
    recipePath: string,
    recipeInferred?: boolean,
  ): LoadTrackedRecipeResult
}

const defaultDependencies: Dependencies = {
  checkoutExists: existsSync,
  fileExists: existsSync,
  loadRecipe: loadTrackedRecipe,
}

/** Gather the sorted union from live registered checkouts without letting one unreadable recipe stop setup. */
export function declaredTunnelSubdomains(
  registered: readonly Project[] = projects(),
  dependencies: Partial<Dependencies> = {},
): DeclaredTunnelSubdomains {
  const deps = { ...defaultDependencies, ...dependencies }
  const labels = new Set<string>()
  const warnings: string[] = []
  for (const project of registered) {
    if (!deps.checkoutExists(project.path)) continue
    const lifecycle = resolvedProjectWorktreeLifecycle(
      project.settings.worktree,
      project.path,
      deps.fileExists,
    )
    if (lifecycle.form !== 'tracked-recipe') continue
    const loaded = deps.loadRecipe(
      project.path,
      lifecycle.recipePath,
      lifecycle.source === 'inferred',
    )
    if (!loaded.ok) {
      warnings.push(
        `Tunnel subdomains skipped for project ${project.name}: ${loaded.errors.join('; ').replaceAll('\n', ' ')}`,
      )
      continue
    }
    for (const label of loaded.recipe?.subdomains ?? []) labels.add(label)
  }
  return { subdomains: [...labels].sort(), warnings }
}
