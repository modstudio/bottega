// concern: change-tree close-out adapter
/** Converts a pending change-tree reconcile into the legacy close-out report shape. */

import { db, nowIso, sessionId, writeTransaction } from '../database/db.ts'
import { observeGitRef } from '../git/git-environment.ts'
import { projectByName, projectByRecordId } from '../project/projects.ts'
import { claimSettlement, settleClaims } from '../resources/resource-claims.ts'
import {
  type CloseOutTaskFlowClient,
  conversationRootAndWorktree,
} from './close-out-preparation.ts'
import type { CloseOutResult } from './close-out-report.ts'
import type { CloseOutIntent, TreeKeepDecision } from './tree-keep-decision.ts'

export type ReleaseChangeTree = (input: {
  path: string
  holderId: string
  excludedRoot: string
  intent: CloseOutIntent
  landingProven: boolean
  taskFlowClient?: CloseOutTaskFlowClient
}) => Promise<{
  matched: boolean
  result?: { reports: { kind: string; reason?: string; remedy?: string }[] }
}>

function branchRefIsAbsent(repo: string, ref: string): boolean {
  try {
    return observeGitRef(repo, ref).outcome === 'absent'
  } catch {
    return false
  }
}

function settleReleasedChangeBranch(runId: string, rootRunId: string, intent: CloseOutIntent) {
  const row = db()
    .query<
      { branch: string | null; projectId: string | null; repo: string | null },
      [string, string]
    >(
      `SELECT COALESCE(root.minted_branch, turn.minted_branch) AS branch,
              COALESCE(root.project_record_id, turn.project_record_id) AS projectId,
              COALESCE(root.repo, turn.repo) AS repo
       FROM run AS turn JOIN run AS root ON root.record_id=? WHERE turn.record_id=?`,
    )
    .get(rootRunId, runId)
  if (!row?.branch) return
  const project = row.projectId
    ? projectByRecordId(row.projectId)
    : row.repo && projectByName(row.repo)
  const ref = `refs/heads/${row.branch}`
  if (!project || !branchRefIsAbsent(project.path, ref)) return
  writeTransaction(() =>
    settleClaims(db(), {
      rootRunId,
      kind: 'branch',
      allocationKey: ref,
      state: 'released',
      settledAt: nowIso(),
      ...claimSettlement(`deleted ${ref}`, `close-out:${intent}`, sessionId()),
    }),
  )
}

export async function releaseChangeTreeBeforeCloseOut(input: {
  runId: string
  dryRun?: boolean
  release: ReleaseChangeTree
  naming: TreeKeepDecision
  intent: CloseOutIntent
  taskFlowClient?: CloseOutTaskFlowClient
}): Promise<CloseOutResult | null> {
  if (input.dryRun || input.naming.action === 'hold') return null
  const recorded = conversationRootAndWorktree(input.runId)
  if (!recorded.worktree) return null
  const changeTree = await input.release({
    path: recorded.worktree,
    holderId: input.runId,
    excludedRoot: recorded.rootRecordId,
    intent: input.intent,
    landingProven: input.intent === 'landed' && input.naming.action === 'proceed-named',
    taskFlowClient: input.taskFlowClient,
  })
  if (!changeTree.matched) return null
  const report = changeTree.result?.reports[0]
  if (!report) return null
  if (report.kind === 'released') {
    settleReleasedChangeBranch(input.runId, recorded.rootRecordId, input.intent)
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
