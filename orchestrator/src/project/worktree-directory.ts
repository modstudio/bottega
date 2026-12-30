import { join } from 'node:path'

/** Relative segments under a registered checkout where Bottega creates disposable trees. */
export const MAIN_CHECKOUT_WORKTREE_RELATIVE_SEGMENTS = ['.claude', 'worktrees'] as const

/** The disposable checkout Bottega chooses for one run under a registered checkout. */
export function runWorktreePath(repoRoot: string, runId: string): string {
  return join(repoRoot, ...MAIN_CHECKOUT_WORKTREE_RELATIVE_SEGMENTS, `orch-${runId}`)
}
