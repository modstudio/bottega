// concern: stray worktree directory decision
/** Pure cleanup policy for non-git directories found below a project's worktrees root. */

import type { SweepHoldEnd } from './cleanup-sweep-decisions.ts'

export type StrayWorktreeFacts = {
  established: boolean
  claimed: boolean
  expired: boolean
  expiresAt: string
  owner?: string
}

export type StrayWorktreeDecision =
  | ({ action: 'report-only' } & SweepHoldEnd)
  | ({ action: 'keep-claimed' } & SweepHoldEnd)
  | ({ action: 'keep-recent' } & SweepHoldEnd)
  | { action: 'archive' }

export function strayWorktreeDecision(facts: StrayWorktreeFacts): StrayWorktreeDecision {
  if (!facts.established)
    return { action: 'report-only', owner: facts.owner ?? 'failed observation: directory' }
  if (facts.claimed) return { action: 'keep-claimed', owner: 'recorded worktree claim' }
  if (!facts.expired) return { action: 'keep-recent', expiresAt: facts.expiresAt }
  return { action: 'archive' }
}
