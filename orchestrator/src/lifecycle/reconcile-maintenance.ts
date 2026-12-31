// concern: reconciler maintenance assembly
/** Collects machine maintenance reports that accompany a change-tree reconcile pass. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { worktreeListPorcelainZ } from '../git/git-environment.ts'
import { type Project, projectsIncludingRetired } from '../project/project-read.ts'
import { registeredTemplateReclamationReports } from '../recipe/database-template-reclamation.ts'
import { reconcilePrepareCaches } from './prepare-cache-reclamation.ts'
import type { ReconcilePassResult } from './reconciler.ts'

/** Run registered project maintenance for one reconcile pass. */
export function reconcileMaintenance() {
  return [
    ...reconcilePrepareCaches(),
    ...registeredTemplateReclamationReports(projectsIncludingRetired()),
  ]
}

/** Report an unavailable orphan inventory without supplying any worktrees for adoption. */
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
