// concern: lifecycle change tree reconciler
/** Runs one bounded change-tree reconciliation pass for an owning machine. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleChangeRecord,
  LifecycleClaimRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { changeLabel } from './change-label.ts'
import type { ChangeTreeTeardownResult } from './change-tree-teardown.ts'
import { type MayReleaseDecision, mayRelease, type ReleaseObservation } from './may-release.ts'
import { liveClaimsForTree } from './tree-liveness.ts'

export type TreeHolderSnapshot = (
  path: string,
) => readonly import('./run-tree-holder.ts').RunTreeHolderFact[]
export type ReadTreeHolders = () => Promise<TreeHolderSnapshot>

type ReconcileTree = {
  change: LifecycleChangeRecord
  tree: LifecycleResourceRecord
}

export type ReconcilerPorts = {
  runTreeHolders(path: string, landed: boolean): ReturnType<TreeHolderSnapshot>
  listTrees(): Promise<readonly ReconcileTree[]>
  listClaims(resourceId: string): Promise<readonly LifecycleClaimRecord[]>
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

export type ReconcileReport = {
  changeId: string
  changeKey: string
  kind: string
  reason?: string
  remedy?: string
}

export type ReconcilePassResult = {
  durationMs: number
  cwdScanMs: number
  outcomes: Record<string, number>
  reports: ReconcileReport[]
  maintenance: { project: string; kind: string; reason?: string; remedy?: string }[]
}

export function formatReconcilePass(result: ReconcilePassResult): string[] {
  const lines = result.reports.map(
    (report) =>
      `${report.changeKey} ${report.kind}: ${report.reason ?? 'reconciled'}${report.remedy ? `; ${report.remedy}` : ''}`,
  )
  lines.push(
    ...result.maintenance.map(
      (report) =>
        `${report.project} ${report.kind}: ${report.reason ?? 'reconciled'}${report.remedy ? `; ${report.remedy}` : ''}`,
    ),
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
  })
  for (const claim of liveness.deadClaims) await ports.clearClaim(claim)
  const decision = mayRelease({
    tree: row.tree,
    changeEpoch: row.change.epoch,
    changeKey: row.change.taskKey,
    machine,
    liveClaims: liveness.liveClaims,
    runTreeHolders: row.tree.path ? ports.runTreeHolders(row.tree.path, observation.landed) : [],
    observation,
  })
  if (decision.kind !== 'release' && decision.kind !== 'archive-then-release')
    return {
      cwdScanMs: observation.cwdScanMs,
      report: {
        changeId: row.change.id,
        changeKey: changeLabel(row.change, true),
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
      changeKey: changeLabel(row.change, true),
      kind: 'decision' in result && result.decision.kind === 'stop' ? 'stop' : result.kind,
      ...('decision' in result && 'reason' in result.decision
        ? { reason: result.decision.reason, remedy: result.decision.remedy }
        : 'message' in result
          ? { reason: result.message }
          : {}),
    },
  }
}

export async function reconcileChangeTrees(input: {
  machine: string
  ports: ReconcilerPorts
  startedAt?: number
  initialReports?: ReconcilePassResult['reports']
  maintenance?: ReconcilePassResult['maintenance']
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
        changeKey: changeLabel(row.change, true),
        kind: 'stop',
        reason,
        remedy: `${PLATFORM_SLUG} change reconcile ${row.change.taskKey ?? row.change.id}`,
      })
    }
  }
  const result = {
    durationMs: performance.now() - started,
    cwdScanMs,
    outcomes,
    reports,
    maintenance: [...(input.maintenance ?? [])],
  }
  input.ports.recordMeasure(result)
  return result
}
