// concern: lifecycle change-tree liveness
/** Owns the one rule that turns recorded attempt claims and observed processes into liveness. */

import type { LifecycleClaimRecord } from '../../../shared/lifecycle-contract.ts'
import { runLeaseState } from '../run/run-lease.ts'
import type { ReleaseClaim } from './may-release.ts'

export async function liveClaimsForTree(input: {
  claims: readonly LifecycleClaimRecord[]
  processIds?: readonly string[]
  excludeAttemptHolderId?: string
  attemptAlive?: (holderId: string) => boolean | Promise<boolean>
}): Promise<{ liveClaims: ReleaseClaim[]; deadClaims: LifecycleClaimRecord[] }> {
  const attemptAlive =
    input.attemptAlive ??
    ((holderId: string) => {
      try {
        return runLeaseState(holderId) === 'held'
      } catch {
        return false
      }
    })
  const live: ReleaseClaim[] = []
  const dead: LifecycleClaimRecord[] = []
  for (const claim of input.claims) {
    if (claim.holderKind !== 'attempt') continue
    if (claim.holderId === input.excludeAttemptHolderId) continue
    if (await attemptAlive(claim.holderId)) {
      live.push({ holderKind: claim.holderKind, holderId: claim.holderId })
    } else {
      dead.push(claim)
    }
  }
  live.push(
    ...(input.processIds ?? []).map((holderId) => ({
      holderKind: 'process' as const,
      holderId,
    })),
  )
  return { liveClaims: live, deadClaims: dead }
}
