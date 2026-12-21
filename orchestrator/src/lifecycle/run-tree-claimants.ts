// concern: lifecycle may-release decision
/** Decides a tree several runs claim from the claimants' states, never from how many there are. */

import { type MayReleaseDecision, runTreeHolderDecision } from './may-release.ts'
import type { RunTreeHolderFact } from './run-tree-holder.ts'
import { holdersForNamers, type RunTreeNamer } from './run-tree-namers.ts'

export type TreeClaimant = { runId: string; state: 'live' | 'terminal' }

export type ClaimedTreeDecision =
  | { kind: 'hold'; decision: MayReleaseDecision }
  | { kind: 'release'; ownerRunId: string; clearRunIds: string[] }

/**
 * A live claimant or a naming cursor holds the tree. When every claimant is terminal the tree is
 * released once, owned by the chain being closed (else the first claimant), and every other
 * claim is cleared with it, so the answer does not depend on which claimant is closed first.
 */
export function claimedTreeDecision(input: {
  claimants: readonly TreeClaimant[]
  namers: readonly RunTreeNamer[]
  closingRunId: string | null
}): ClaimedTreeDecision {
  const named = new Set(
    input.namers.flatMap((namer) => (namer.kind === 'live-run' ? [namer.recordId] : [])),
  )
  const unnamedLive: RunTreeNamer[] = input.claimants
    .filter((claimant) => claimant.state === 'live' && !named.has(claimant.runId))
    .map((claimant) => ({ kind: 'live-run', recordId: claimant.runId }))
  const holders: RunTreeHolderFact[] = holdersForNamers([...input.namers, ...unnamedLive], null)
  if (holders.length > 0 && input.claimants.length > 1)
    holders.push({ kind: 'multiple-claims', claimants: input.claimants.map((c) => c.runId) })
  const decision = runTreeHolderDecision(holders)
  if (decision) return { kind: 'hold', decision }
  const owner =
    input.claimants.find((claimant) => claimant.runId === input.closingRunId) ?? input.claimants[0]
  if (!owner) throw new Error('a claimed tree needs at least one claimant')
  return {
    kind: 'release',
    ownerRunId: owner.runId,
    clearRunIds: input.claimants.map((c) => c.runId).filter((id) => id !== owner.runId),
  }
}
