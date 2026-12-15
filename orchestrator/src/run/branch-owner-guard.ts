// concern: branch-owner-guard
/** Guards worktree creation against another live conversation on the branch. */

import { refusal } from '../../../shared/refusal.ts'
import { db } from '../database/db.ts'
import { JOBS } from '../jobs/jobs.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  aliveBranchConversationOwner,
  type BranchConversationRow,
  jobWritesRepo,
} from './branch-conversation-owner.ts'

function aliveOwnerOnBranch(input: {
  branch: string
  conversationRootId: string | null
  projectId: string | null
}): BranchConversationRow | null {
  const rows = db()
    .query(
      `SELECT record_id, number, parent_run_record_id, status, branch, job FROM run
       WHERE branch=? AND status IN ('running','asking')
         AND project_record_id=?
       ORDER BY number`,
    )
    .all(input.branch, input.projectId) as Omit<BranchConversationRow, 'writesRepo'>[]
  const declaredRows = rows.map((row) => ({
    ...row,
    writesRepo: jobWritesRepo(row.job, JOBS),
  }))
  return aliveBranchConversationOwner(declaredRows, input.branch, input.conversationRootId)
}

export function assertBranchHasNoAliveOwner(input: {
  branch: string | undefined
  conversationRootId: string | null
  projectId: string | null
  retryCommand?: string
}): void {
  const branch = input.branch
  if (!branch) return
  const owner = aliveOwnerOnBranch({ ...input, branch })
  if (!owner) return
  throw new RefusalError(
    refusal(
      'run.branch-has-live-owner',
      `refusing to create a worktree on branch ${input.branch}: run ${owner.number} (${owner.status}) in another conversation is alive; two live writer conversations never share one task branch`,
      {
        kind: 'edit',
        text: input.retryCommand
          ? `wait for or stop run ${owner.number}, then retry ${input.retryCommand}`
          : `wait for or stop run ${owner.number}, or dispatch with an explicit --base to cut a separate branch`,
      },
    ),
  )
}
