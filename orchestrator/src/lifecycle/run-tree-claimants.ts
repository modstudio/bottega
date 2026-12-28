// concern: lifecycle may-release decision
/** Decides a tree several runs claim from the claimants' states, never from how many there are. */

import { type MayReleaseDecision, runTreeHolderDecision } from './may-release.ts'
import { holdersForNamers, type RunTreeNamer, releaseHolders } from './run-tree-namers.ts'

export type TreeClaimant = {
  runId: string
  state: 'live' | 'terminal'
  /** Only a lifecycle run can own the release; an ordinary run is held or cleared with the rest. */
  lifecycle: boolean
}

export type ClaimedTreeDecision =
  | { kind: 'hold'; decision: Extract<MayReleaseDecision, { kind: 'keep' | 'stop' }> }
  | { kind: 'release'; ownerRunId: string; clearRunIds: string[] }

/**
 * A live claimant or a naming cursor holds the tree. When every claimant is terminal the tree is
 * released once, owned by the closing chain (else the first lifecycle claimant), and every other
 * claim is cleared with it, so the answer does not depend on which claimant is closed first.
 */
export function claimedTreeDecision(input: {
  claimants: readonly TreeClaimant[]
  namers: readonly RunTreeNamer[]
  passesCursor: boolean
  closingRunId: string | null
}): ClaimedTreeDecision {
  const named = new Set(
    input.namers.flatMap((namer) => (namer.kind === 'live-run' ? [namer.recordId] : [])),
  )
  const unnamedLive: RunTreeNamer[] = input.claimants
    .filter((claimant) => claimant.state === 'live' && !named.has(claimant.runId))
    .map((claimant) => ({ kind: 'live-run', recordId: claimant.runId }))
  const decision = runTreeHolderDecision(
    releaseHolders(holdersForNamers([...input.namers, ...unnamedLive], null), input.passesCursor),
  )
  if (decision?.kind === 'keep' || decision?.kind === 'stop') return { kind: 'hold', decision }
  const owners = input.claimants.filter((claimant) => claimant.lifecycle)
  const owner = owners.find((claimant) => claimant.runId === input.closingRunId) ?? owners[0]
  if (!owner) throw new Error('a claimed tree needs at least one lifecycle claimant')
  return {
    kind: 'release',
    ownerRunId: owner.runId,
    clearRunIds: input.claimants.map((c) => c.runId).filter((id) => id !== owner.runId),
  }
}
