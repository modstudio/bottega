/** Applies the independent archive-retention policies used by cleanup sweep. */

import { pruneExpiredBranchDisposalArchives } from '../branch/branch-disposal.ts'
import { deletePendingRemovals } from '../worktree/worktree-directory-removal.ts'
import type { CleanupPresentation } from './cleanup.ts'
import { pruneReaderCloneArchives } from './reader-clone-archive-retention.ts'

export function pruneSweepArchives(input: {
  dryRun: boolean
  project?: string
  presentation: CleanupPresentation
}): { failed: boolean } {
  const reader = pruneReaderCloneArchives({
    dryRun: input.dryRun,
    presentation: input.presentation,
  })
  const branch = pruneExpiredBranchDisposalArchives({
    dryRun: input.dryRun,
    project: input.project,
    log: input.presentation.log,
    error: input.presentation.error,
  })
  return { failed: reader.failed > 0 || branch.failed }
}

export function sweepPendingWorktreeRemovals(
  project: { path: string; name: string },
  options: { dryRun: boolean; presentation: CleanupPresentation },
): void {
  const { deleted, stayed, wouldDelete } = deletePendingRemovals(project.path, {
    dryRun: options.dryRun,
  })
  if (deleted)
    options.presentation.log(`${project.name}: deleted ${deleted} pending worktree directories`)
  for (const path of wouldDelete)
    options.presentation.log(`${project.name}: would delete pending worktree directory ${path}`)
  for (const { path, reason } of stayed)
    options.presentation.error(`${project.name}: pending deletion of ${path}: ${reason}`)
}
