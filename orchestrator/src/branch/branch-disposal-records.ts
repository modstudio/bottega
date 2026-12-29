// concern: branch disposal records
/** Reads recorded branch disposals for a project. */

import type { Database } from 'bun:sqlite'
import type { BranchDisposalReason } from './branch-disposal-decision.ts'

export type BranchDisposalRecord = {
  branch: string
  reason: BranchDisposalReason
  disposed_at: string
}

export function readBranchDisposals(database: Database, projectId: string): BranchDisposalRecord[] {
  return database
    .query<BranchDisposalRecord, [string]>(
      'SELECT branch, reason, disposed_at FROM branch_disposal WHERE project_record_id=?',
    )
    .all(projectId)
}
