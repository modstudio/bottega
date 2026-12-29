// concern: lifecycle change-tree liveness
/** Owns the one rule that turns recorded attempt claims and observed processes into liveness. */

import type { LifecycleClaimRecord } from '../../../shared/lifecycle-contract.ts'
import { processSignalOutcome } from '../../../shared/process-identity.ts'
import { db } from '../database/db.ts'
import { runAlive } from '../run/run-alive.ts'
import { runLeaseState } from '../run/run-lease.ts'
import type { ReleaseClaim } from './may-release.ts'

/** Setup can precede the run lease. Keep the attempt when the row, PID, or liveness is unknown. */
export function provisionAttemptAlive(runId: string): boolean {
  try {
    const row = db()
      .query<{ status: string; pid: number | null }, [string]>(
        'SELECT status,pid FROM run WHERE record_id=?',
      )
      .get(runId)
    if (!row) return true
    return runAlive({
      status: row.status,
      lease: runLeaseState(runId),
      pidAlive: processMayBeAlive(row.pid),
    })
  } catch {
    return true
  }
}

function processMayBeAlive(pid: number | null): boolean {
  if (pid === null) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return processSignalOutcome(error) !== 'absent'
  }
}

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
