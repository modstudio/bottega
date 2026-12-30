// concern: change-tree close-out adapter
/** Converts a pending change-tree reconcile into the legacy close-out report shape. */

import { settleDeletedMintedBranch } from '../branch/create-time-settlement.ts'
import { db } from '../database/db.ts'
import { projectByName, projectByRecordId } from '../project/projects.ts'
import {
  type CloseOutTaskFlowClient,
  conversationRootAndWorktree,
} from './close-out-preparation.ts'
import type { CloseOutResult, CloseOutTreeHold } from './close-out-report.ts'
import type { CloseOutIntent, TreeKeepDecision } from './tree-keep-decision.ts'

export type ReleaseChangeTree = (input: {
  path: string
  holderId: string
  excludedRoot: string
  intent: CloseOutIntent
  landingProven: boolean
  releaseOwnIssueLease?: boolean
  taskFlowClient?: CloseOutTaskFlowClient
}) => Promise<{
  matched: boolean
  result?: { reports: { kind: string; reason?: string; remedy?: string }[] }
}>

function settleReleasedChangeBranches(runId: string, rootRunId: string, intent: CloseOutIntent) {
  const row = db()
    .query<
      {
        turnBranch: string | null
        rootBranch: string | null
        projectId: string | null
        repo: string | null
      },
      [string, string]
    >(
      `SELECT turn.minted_branch AS turnBranch, root.minted_branch AS rootBranch,
              COALESCE(root.project_record_id, turn.project_record_id) AS projectId,
              COALESCE(root.repo, turn.repo) AS repo
       FROM run AS turn JOIN run AS root ON root.record_id=? WHERE turn.record_id=?`,
    )
    .get(rootRunId, runId)
  if (!row?.turnBranch && !row?.rootBranch) return
  const project = row.projectId
    ? projectByRecordId(row.projectId)
    : row.repo && projectByName(row.repo)
  if (!project) return

  const verb = `close-out:${intent}` as const
  if (row.turnBranch) settleDeletedMintedBranch(project.path, row.turnBranch, rootRunId, verb)
  if (row.rootBranch && row.rootBranch !== row.turnBranch)
    settleDeletedMintedBranch(project.path, row.rootBranch, rootRunId, verb)
}

export async function releaseChangeTreeBeforeCloseOut(input: {
  runId: string
  dryRun?: boolean
  release: ReleaseChangeTree
  hold: CloseOutTreeHold
  naming: TreeKeepDecision
  intent: CloseOutIntent
  releaseOwnIssueLease?: boolean
  taskFlowClient?: CloseOutTaskFlowClient
}): Promise<CloseOutResult | null> {
  const kept = 'kept' in input.hold && input.hold.kept
  if (input.dryRun || input.hold.held || kept) return null
  const recorded = conversationRootAndWorktree(input.runId)
  if (!recorded.worktree) return null
  const changeTree = await input.release({
    path: recorded.worktree,
    holderId: input.runId,
    excludedRoot: recorded.rootRecordId,
    intent: input.intent,
    landingProven: input.intent === 'landed' && input.naming.action === 'proceed-named',
    taskFlowClient: input.taskFlowClient,
    releaseOwnIssueLease: input.releaseOwnIssueLease,
  })
  if (!changeTree.matched) return null
  const report = changeTree.result?.reports[0]
  if (!report) return null
  if (report.kind === 'released') {
    settleReleasedChangeBranches(input.runId, recorded.rootRecordId, input.intent)
    return null
  }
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
