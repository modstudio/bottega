// concern: stray worktree directory decision
/** Pure cleanup policy for non-git directories found below a project's worktrees root. */

// A provisioner gets a full hour to finish creating and registering a tree before
// cleanup may consider it abandoned. Directory creation and Git setup normally
// complete together, so this also protects a tree whose creation is in progress.
export type StrayWorktreeFacts = {
  established: boolean
  claimed: boolean
  expired: boolean
  expiresAt: string
  owner?: string
}

export type StrayWorktreeDecision =
  | { action: 'report-only'; owner: string }
  | { action: 'keep-claimed'; owner: string }
  | { action: 'keep-recent'; expiresAt: string }
  | { action: 'archive' }

export function strayWorktreeDecision(facts: StrayWorktreeFacts): StrayWorktreeDecision {
  if (!facts.established)
    return { action: 'report-only', owner: facts.owner ?? 'named failed observation' }
  if (facts.claimed) return { action: 'keep-claimed', owner: 'recorded worktree claim' }
  if (!facts.expired)
    return { action: 'keep-recent', expiresAt: facts.expiresAt }
  return { action: 'archive' }
}
