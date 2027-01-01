// concern: comparison of workflow tree handles
export type ChangeTreeHandles = { branch: string | null; worktree: string | null }

export const TREE_ARGUMENT_NAMES = ['branch', 'worktree'] as const

/** Return the supplied handles that would override a live recorded tree. */
export function differingTreeHandles(
  named: ChangeTreeHandles,
  recorded: ChangeTreeHandles | null | undefined,
): ChangeTreeHandles {
  if (recorded?.worktree == null) return named
  return {
    branch: named.branch === recorded.branch ? null : named.branch,
    worktree: named.worktree === recorded.worktree ? null : named.worktree,
  }
}
