// concern: retain a flow's checkout when a borrower closes

import { db } from '../database/db.ts'
import { realpathOrSpelled } from '../git/checkout-identity.ts'
import { gitContext } from '../git/git-environment.ts'
import { JOBS } from '../jobs/jobs.ts'
import { jobWritesRepo } from '../run/branch-conversation-owner.ts'
import { isSyntheticLifecycleJob } from '../run/synthetic-lifecycle-job.ts'
import { shellWord } from '../workflow/workflow-cursor-format.ts'
import type { OpenCursorWorktree } from '../workflow/workflow-cursor-worktrees.ts'

export function borrowedFlowTree(
  runId: string,
  path: string | null,
  cursors: OpenCursorWorktree[],
  discard?: boolean,
) {
  if (!path) return null
  const row = db()
    .query<{ job: string; base_commit: string | null; branch: string | null }, [string]>(
      'SELECT job, base_commit, branch FROM run WHERE record_id=?',
    )
    .get(runId)
  if (!row || isSyntheticLifecycleJob(row.job) || !jobWritesRepo(row.job, JOBS)) return null
  const canonical = realpathOrSpelled(path)
  const flow = cursors.find(
    (cursor) => cursor.flow && realpathOrSpelled(cursor.worktree) === canonical,
  )
  if (!flow) return null
  const detail = `flow ${flow.number} keeps its worktree at ${path}`
  return {
    runId,
    worktree: path,
    outcome: 'forgotten' as const,
    detail: discard ? flowDiscardDetail(detail, path, row.base_commit, row.branch) : detail,
  }
}

function flowDiscardDetail(
  detail: string,
  path: string,
  base: string | null,
  branch: string | null,
) {
  if (!base || !branch) return detail
  const range = `${base}..refs/heads/${branch}`
  const count = gitContext(path, 'rev-list', '--count', range)
  const log = `git -C ${shellWord(path)} log ${shellWord(range)}`
  return count === null
    ? `${detail}; could not count commits since the run started; show the range with ${log}`
    : `${detail}; ${count} commits on the branch since the run started (may include later work); show them with ${log}`
}
