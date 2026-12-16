// concern: lifecycle change tree reconciler
/** Runs one bounded change-tree reconciliation pass for an owning machine. */

import type {
  LifecycleChangeRecord,
  LifecycleClaimRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import type { ChangeTreeTeardownResult } from './change-tree-teardown.ts'
import {
  mayRelease,
  type MayReleaseDecision,
  type ReleaseClaim,
  type ReleaseObservation,
} from './may-release.ts'

export type ReconcileTree = { change: LifecycleChangeRecord; tree: LifecycleResourceRecord }
export type ReconcileOutcome = MayReleaseDecision['kind'] | ChangeTreeTeardownResult['kind']

export type ReconcilerPorts = {
  listTrees(): Promise<readonly ReconcileTree[]>
  listClaims(resourceId: string): Promise<readonly LifecycleClaimRecord[]>
  attemptAlive(holderId: string): Promise<boolean>
  clearClaim(claim: LifecycleClaimRecord): Promise<void>
  observe(row: ReconcileTree): Promise<ReleaseObservation & { cwdScanMs: number; processIds: string[] }>
  teardown(
    row: ReconcileTree,
    decision: Extract<MayReleaseDecision, { kind: 'release' | 'archive-then-release' }>,
    observation: ReleaseObservation,
  ): Promise<ChangeTreeTeardownResult>
  recordMeasure(input: {
    durationMs: number
    cwdScanMs: number
    outcomes: Readonly<Record<string, number>>
  }): void
}

export type ReconcilePassResult = {
  durationMs: number
  cwdScanMs: number
  outcomes: Record<string, number>
}

const increment = (outcomes: Record<string, number>, name: string) => {
  outcomes[name] = (outcomes[name] ?? 0) + 1
}

async function liveAttemptClaims(
  claims: readonly LifecycleClaimRecord[],
  ports: ReconcilerPorts,
): Promise<ReleaseClaim[]> {
  const live: ReleaseClaim[] = []
  for (const claim of claims) {
    if (claim.holderKind !== 'attempt') continue
    if (await ports.attemptAlive(claim.holderId)) {
      live.push({ holderKind: claim.holderKind, holderId: claim.holderId })
    } else {
      await ports.clearClaim(claim)
    }
  }
  return live
}

export async function reconcileChangeTrees(input: {
  machine: string
  ports: ReconcilerPorts
}): Promise<ReconcilePassResult> {
  const started = performance.now()
  const outcomes: Record<string, number> = {}
  let cwdScanMs = 0
  for (const row of await input.ports.listTrees()) {
    const claims = await liveAttemptClaims(await input.ports.listClaims(row.tree.id), input.ports)
    const observation = await input.ports.observe(row)
    cwdScanMs += observation.cwdScanMs
    claims.push(
      ...observation.processIds.map((holderId) => ({
        holderKind: 'process' as const,
        holderId,
      })),
    )
    const decision = mayRelease({
      tree: row.tree,
      changeEpoch: row.change.epoch,
      changeKey: row.change.taskKey,
      machine: input.machine,
      liveClaims: claims,
      observation,
    })
    if (decision.kind === 'release' || decision.kind === 'archive-then-release') {
      const result = await input.ports.teardown(row, decision, observation)
      increment(outcomes, result.kind)
    } else {
      increment(outcomes, decision.kind)
    }
  }
  const result = { durationMs: performance.now() - started, cwdScanMs, outcomes }
  input.ports.recordMeasure(result)
  return result
}
