// concern: change-tree close-out adapter
/** Converts a pending change-tree reconcile into the legacy close-out report shape. */

import {
  type CloseOutTaskFlowClient,
  conversationRootAndWorktree,
} from './close-out-preparation.ts'
import type { CloseOutResult } from './close-out-report.ts'
import type { CloseOutIntent } from './tree-keep-decision.ts'

export type ReleaseChangeTree = (input: {
  path: string
  holderId: string
  excludedRoot: string
  intent: CloseOutIntent
  taskFlowClient?: CloseOutTaskFlowClient
}) => Promise<{
  matched: boolean
  result?: { reports: { kind: string; reason?: string; remedy?: string }[] }
}>

export async function releaseChangeTreeBeforeCloseOut(input: {
  runId: string
  dryRun?: boolean
  release: ReleaseChangeTree
  intent: CloseOutIntent
  taskFlowClient?: CloseOutTaskFlowClient
}): Promise<CloseOutResult | null> {
  if (input.dryRun) return null
  const recorded = conversationRootAndWorktree(input.runId)
  if (!recorded.worktree) return null
  const changeTree = await input.release({
    path: recorded.worktree,
    holderId: input.runId,
    excludedRoot: recorded.rootRecordId,
    intent: input.intent,
    taskFlowClient: input.taskFlowClient,
  })
  if (!changeTree.matched) return null
  const report = changeTree.result?.reports[0]
  if (!report || report.kind === 'released') return null
  return {
    runId: input.runId,
    worktree: recorded.worktree,
    outcome: 'held',
    reportOutcome: 'kept',
    detail: [
      report.reason ?? `change tree reconciliation is pending (${report.kind})`,
      report.remedy,
    ]
      .filter(Boolean)
      .join('; '),
  }
}
