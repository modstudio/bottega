// concern: reconciler maintenance assembly
/** Collects machine maintenance reports that accompany a change-tree reconcile pass. */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { isDefaultLocalProject } from '../database/project-register-store.ts'
import { worktreeListPorcelainZ } from '../git/git-environment.ts'
import { type Project, projectsIncludingRetired } from '../project/project-read.ts'
import { registeredTemplateReclamationReports } from '../recipe/database-template-reclamation.ts'
import { reconcilePrepareCaches } from './prepare-cache-reclamation.ts'
import type { ReconcilePassResult } from './reconciler.ts'

/** Is a repository expected here? The project a fresh install creates has none until someone adds one. */
export const expectsRepository = (project: Pick<Project, 'name' | 'path'>) =>
  !isDefaultLocalProject(project) || existsSync(join(project.path, '.git'))

/** Run registered project maintenance for one reconcile pass. */
export function reconcileMaintenance() {
  const projects = projectsIncludingRetired().filter(expectsRepository)
  return [...reconcilePrepareCaches(projects), ...registeredTemplateReclamationReports(projects)]
}

/** Read the worktrees orphan adoption may consider; null means the read failed and is reported as held. */
export function readOrphanWorktreeInventory(
  project: Pick<Project, 'name' | 'path'>,
  maintenance: ReconcilePassResult['maintenance'],
): string | null {
  try {
    return worktreeListPorcelainZ(project.path)
  } catch (error) {
    maintenance.push({
      project: project.name,
      kind: 'held',
      reason: `orphan worktree inventory unavailable at ${project.path} (${error instanceof Error ? error.message : String(error)})`,
      remedy: `inspect ${PLATFORM_SLUG} project list`,
    })
    return null
  }
}
