// concern: worktree-remove-refusals
/** Knows the refusal for deleting a branch whose tip moved after the removal classified it; it must not know git, worktrees, runs or commands. */
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'

/** The refusal for a branch whose tip is no longer the tip the removal classified. */
export function branchMovedSinceClassifiedRefusal(
  branch: string,
  classifiedTip: string | null,
  currentTip: string | null,
): RefusalError {
  return new RefusalError(
    refusal(
      'worktree.branch-moved-since-classified',
      `refusing to delete branch ${branch}: branch moved since it was classified (${classifiedTip ?? 'absent'} to ${currentTip ?? 'absent'})`,
      {
        kind: 'edit',
        text: 'retry the removal so the branch is classified again from its current tip',
      },
    ),
  )
}
