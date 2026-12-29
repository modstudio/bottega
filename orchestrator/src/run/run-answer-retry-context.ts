// concern: answer retry context
/** Gathers checkout and continuation facts before run-answer dispatches a retry. */

import { db } from '../database/db.ts'
import { continuationCheckoutForRetry } from './continuation-checkout-service.ts'
import {
  type ContinueRunDependencies,
  continuationInstructionsForFreshRetry,
} from './run-control.ts'
import { resolveWritingRetryWorkspace } from './run-retry-workspace.ts'
import { admitRebuiltRunTree } from './run-tree-admission.ts'

type RetryContextRow = {
  root_record_id: string
  root_cwd: string | null
  repo: string | null
  job: string
  launch_key: string | null
  project_record_id: string | null
  branch_kept: string | null
  branch_kept_tip: string | null
}

export async function freshRetryContext(input: {
  id: string
  row: RetryContextRow
  neverStarted: boolean
  readsRepo: boolean
  writesRepo: boolean
  needsWritingWorkspace: boolean
  hasRecordedRulings: boolean
  latestTurnStatus: string
  cursorWorktree: string | null
  cursorTreeAttribution: ContinueRunDependencies['cursorTreeAttribution']
}) {
  const latestCheckout = db()
    .query(
      `SELECT cwd,worktree,base_commit FROM run
       WHERE record_id=? OR parent_run_record_id=? ORDER BY turn DESC,number DESC LIMIT 1`,
    )
    .get(input.row.root_record_id, input.row.root_record_id) as {
    cwd: string | null
    worktree: string | null
    base_commit: string | null
  }
  const instructions = continuationInstructionsForFreshRetry(
    input.writesRepo,
    input.id,
    input.row.root_record_id,
  )
  const workspace = input.needsWritingWorkspace
    ? await resolveWritingRetryWorkspace({
        id: input.id,
        rootId: input.row.root_record_id,
        job: input.row.job,
        launchKey: input.row.launch_key,
        admitRebuild: (project, branch) =>
          admitRebuiltRunTree(project, input.row.launch_key, branch),
        repo: input.row.repo,
        projectId: input.row.project_record_id,
        branchKept: input.row.branch_kept,
        branchKeptTip: input.row.branch_kept_tip,
        strandedRecordOnly: input.hasRecordedRulings && input.latestTurnStatus === 'asking',
        cursorWorktree: input.cursorWorktree,
        cursorTreeAttribution: input.cursorTreeAttribution,
      })
    : null
  const checkout = continuationCheckoutForRetry(input.neverStarted, {
    rootId: input.row.root_record_id,
    requiresRepo: input.readsRepo,
    latestCwd: latestCheckout.cwd,
    rootCwd: input.row.root_cwd,
    rootRepo: input.row.repo,
  })
  return {
    latestCheckout,
    checkout,
    instructions,
    workspace,
  }
}
