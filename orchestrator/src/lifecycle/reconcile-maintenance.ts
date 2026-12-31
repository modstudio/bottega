// concern: reconciler maintenance assembly
/** Collects machine maintenance reports that accompany a change-tree reconcile pass. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { defaultLocalProjectPath } from '../database/project-register-store.ts'
import { worktreeListPorcelainZ } from '../git/git-environment.ts'
import { type Project, projectsIncludingRetired } from '../project/project-read.ts'
import { registeredTemplateReclamationReports } from '../recipe/database-template-reclamation.ts'
import { reconcilePrepareCaches } from './prepare-cache-reclamation.ts'
import type { ReconcilePassResult } from './reconciler.ts'

/** The project a fresh install creates for its own tasks holds no repository by design. */
const holdsRepository = (project: Pick<Project, 'path'>) =>
  project.path !== defaultLocalProjectPath()

/** Run registered project maintenance for one reconcile pass. */
export function reconcileMaintenance() {
  const projects = projectsIncludingRetired().filter(holdsRepository)
  return [...reconcilePrepareCaches(projects), ...registeredTemplateReclamationReports(projects)]
}

/** Report an unavailable orphan inventory without supplying any worktrees for adoption. */
export function readOrphanWorktreeInventory(
  project: Pick<Project, 'name' | 'path'>,
  maintenance: ReconcilePassResult['maintenance'],
): string | null {
  if (!holdsRepository(project)) return null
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
