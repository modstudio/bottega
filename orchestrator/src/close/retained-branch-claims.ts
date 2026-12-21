// concern: retained branch claim recording
/** Records the branch a close-out keeps, on the run row and in its branch and retained-ref claims. */

import { db, nowIso, writeTransaction } from '../database/db.ts'
import { recordRetainedRefClaim, settleClaims } from '../resources/resource-claims.ts'

type Settlement = ReturnType<typeof import('../resources/resource-claims.ts').claimSettlement>

export function recordRetainedBranchClaims(input: {
  tip: string | null
  retainedRef?: string | null
  retainedBranch: string | null
  turnHead: { branch: string; tip: string } | null
  row: { record_id: string; root_record_id: string }
  projectRecordId: string | null
  settlement: (detail: string) => Settlement
}): void {
  const { tip, retainedRef, retainedBranch, turnHead, row } = input
  if (!retainedBranch || !tip) return
  const retain = (allocationKey: string, at: string) =>
    settleClaims(db(), {
      rootRunId: row.root_record_id,
      kind: 'branch',
      state: 'retained',
      settledAt: nowIso(),
      ...input.settlement(`branch retained at ${at}`),
      allocationKey,
    })
  writeTransaction(() => {
    db()
      .query('UPDATE run SET branch_kept=?, branch_kept_tip=? WHERE record_id=?')
      .run(retainedBranch, tip, row.root_record_id)
    if (row.record_id !== row.root_record_id && turnHead) {
      db()
        .query('UPDATE run SET branch_kept=?, branch_kept_tip=? WHERE record_id=?')
        .run(turnHead.branch, turnHead.tip, row.record_id)
      retain(`refs/heads/${turnHead.branch}`, turnHead.tip)
    }
    retain(`refs/heads/${retainedBranch}`, tip)
    if (retainedRef)
      recordRetainedRefClaim(db(), {
        rootRunId: row.root_record_id,
        runId: row.record_id,
        projectId: input.projectRecordId,
        ref: retainedRef,
        tip,
        claimedAt: nowIso(),
      })
  })
}
