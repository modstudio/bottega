// concern: lifecycle change tree reconciler
/** Runs one bounded change-tree reconciliation pass for an owning machine. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleChangeRecord,
  LifecycleClaimRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import type { ChangeTreeTeardownResult } from './change-tree-teardown.ts'
import {
  type MayReleaseDecision,
  mayRelease,
  type ReleaseClaim,
  type ReleaseObservation,
} from './may-release.ts'

type ReconcileTree = { change: LifecycleChangeRecord; tree: LifecycleResourceRecord }

export type ReconcilerPorts = {
  listTrees(): Promise<readonly ReconcileTree[]>
  listClaims(resourceId: string): Promise<readonly LifecycleClaimRecord[]>
  attemptAlive(holderId: string): Promise<boolean>
  clearClaim(claim: LifecycleClaimRecord): Promise<void>
  observe(
    row: ReconcileTree,
  ): Promise<ReleaseObservation & { cwdScanMs: number; processIds: string[] }>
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
  reports: { changeId: string; changeKey: string; kind: string; reason?: string; remedy?: string }[]
}

export function formatReconcilePass(result: ReconcilePassResult): string[] {
  const lines = result.reports.map(
    (report) =>
      `${report.changeKey} ${report.kind}: ${report.reason ?? 'reconciled'}${report.remedy ? `; ${report.remedy}` : ''}`,
  )
  const summary = Object.entries(result.outcomes)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([kind, count]) => `${kind}=${count}`)
    .join(' ')
  lines.push(`change reconcile: ${summary || 'no changes'} (${result.durationMs.toFixed(1)}ms)`)
  return lines
}

const increment = (outcomes: Record<string, number>, name: string) => {
  outcomes[name] = (outcomes[name] ?? 0) + 1
}

async function reconcileTree(
  row: ReconcileTree,
  machine: string,
  ports: ReconcilerPorts,
): Promise<{ cwdScanMs: number; report: ReconcilePassResult['reports'][number] }> {
  const claims = await ports.listClaims(row.tree.id)
  const observation = await ports.observe(row)
  const liveness = await liveClaimsForTree({
    claims,
    processIds: observation.processIds,
    attemptAlive: ports.attemptAlive,
  })
  for (const claim of liveness.deadClaims) await ports.clearClaim(claim)
  const decision = mayRelease({
    tree: row.tree,
    changeEpoch: row.change.epoch,
    changeKey: row.change.taskKey,
    machine,
    liveClaims: liveness.liveClaims,
    observation,
  })
  if (decision.kind !== 'release' && decision.kind !== 'archive-then-release')
    return {
      cwdScanMs: observation.cwdScanMs,
      report: {
        changeId: row.change.id,
        changeKey: row.change.taskKey,
        kind: decision.kind,
        reason: decision.reason,
        remedy: decision.remedy,
      },
    }
  const result = await ports.teardown(row, decision, observation)
  return {
    cwdScanMs: observation.cwdScanMs,
    report: {
      changeId: row.change.id,
      changeKey: row.change.taskKey,
      kind: result.kind,
      ...('decision' in result && 'reason' in result.decision
        ? { reason: result.decision.reason, remedy: result.decision.remedy }
        : 'message' in result
          ? { reason: result.message }
          : {}),
    },
  }
}

export async function liveClaimsForTree(input: {
  claims: readonly LifecycleClaimRecord[]
  processIds?: readonly string[]
  attemptAlive(holderId: string): boolean | Promise<boolean>
  excludeAttemptHolderId?: string
}): Promise<{ liveClaims: ReleaseClaim[]; deadClaims: LifecycleClaimRecord[] }> {
  const live: ReleaseClaim[] = []
  const dead: LifecycleClaimRecord[] = []
  for (const claim of input.claims) {
    if (claim.holderKind !== 'attempt') continue
    if (claim.holderId === input.excludeAttemptHolderId) continue
    if (await input.attemptAlive(claim.holderId)) {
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

export async function reconcileChangeTrees(input: {
  machine: string
  ports: ReconcilerPorts
  startedAt?: number
  initialReports?: ReconcilePassResult['reports']
}): Promise<ReconcilePassResult> {
  const started = input.startedAt ?? performance.now()
  const reports: ReconcilePassResult['reports'] = [...(input.initialReports ?? [])]
  const outcomes: Record<string, number> = reports.reduce<Record<string, number>>(
    (counts, report) => {
      increment(counts, report.kind)
      return counts
    },
    {},
  )
  let cwdScanMs = 0
  for (const row of await input.ports.listTrees()) {
    try {
      const reconciled = await reconcileTree(row, input.machine, input.ports)
      cwdScanMs += reconciled.cwdScanMs
      increment(outcomes, reconciled.report.kind)
      reports.push(reconciled.report)
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause)
      increment(outcomes, 'stop')
      reports.push({
        changeId: row.change.id,
        changeKey: row.change.taskKey,
        kind: 'stop',
        reason,
        remedy: `${PLATFORM_SLUG} change reconcile ${row.change.taskKey}`,
      })
    }
  }
  const result = { durationMs: performance.now() - started, cwdScanMs, outcomes, reports }
  input.ports.recordMeasure(result)
  return result
}
