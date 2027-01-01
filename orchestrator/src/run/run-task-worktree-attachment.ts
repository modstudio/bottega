// concern: lock and validate an attached task worktree before recording the writer

import { refusal, renderRemedyLine } from '../../../shared/refusal.ts'
import type { TaskBranchCandidate } from '../branch/task-branch.ts'
import { nowIso, sessionId } from '../database/db.ts'
import { appendRunEvent } from '../events.ts'
import { branchOf, gitContext } from '../git/git-environment.ts'
import { withWorktreeCreateLock, withWorktreeLease } from '../project/project-lock.ts'
import { RefusalError } from '../refusal-error.ts'
import { worktreeExists } from '../worktree/worktree.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import { assertBranchHasNoAliveOwner } from './branch-owner-guard.ts'
import { assertFlowTreeClean, flowTreeWriter, refuseFlowWriter } from './run-flow-workspace.ts'

const REPEAT_DISPATCH_REMEDY = 'repeat the dispatch to resolve the task branch again'

export function attachTaskWorktree(
  runId: string,
  inheritedWorktree: Worktree,
  candidate: TaskBranchCandidate,
  borrowsFlow: boolean,
  recordWorktree: () => void,
): void {
  try {
    withWorktreeLease(
      inheritedWorktree.repoRoot,
      inheritedWorktree.path,
      { session: sessionId(), what: `attach task branch for run ${runId}` },
      () =>
        withWorktreeCreateLock(inheritedWorktree.repoRoot, () => {
          if (borrowsFlow) {
            const writer = flowTreeWriter(inheritedWorktree.path, runId)
            if (writer !== null) refuseFlowWriter(writer)
            assertFlowTreeClean(inheritedWorktree.path)
          } else
            assertBranchHasNoAliveOwner({
              branch: inheritedWorktree.branch,
              conversationRootId: runId,
              projectId: candidate.projectId,
            })
          if (!worktreeExists(inheritedWorktree.path)) {
            throw new RefusalError(
              refusal(
                'run.attach-worktree-missing',
                `refusing to attach run ${runId}: retained worktree ${inheritedWorktree.path} no longer exists`,
                {
                  kind: 'edit',
                  text: REPEAT_DISPATCH_REMEDY,
                },
              ),
            )
          }
          const branch = branchOf(inheritedWorktree.path)
          const tip = gitContext(inheritedWorktree.path, 'rev-parse', '--verify', 'HEAD^{commit}')
          if (branch !== inheritedWorktree.branch || tip !== candidate.tip) {
            throw new RefusalError(
              refusal(
                'run.attach-worktree-moved',
                `refusing to attach run ${runId}: ${inheritedWorktree.path} moved from ${inheritedWorktree.branch} at ${candidate.tip}; task branch resolution and attachment must describe the same tree`,
                {
                  kind: 'edit',
                  text: REPEAT_DISPATCH_REMEDY,
                },
              ),
            )
          }
          recordWorktree()
          appendRunEvent(runId, {
            ts: nowIso(),
            type: 'text',
            text: `attached existing task branch ${inheritedWorktree.branch} at ${inheritedWorktree.path}`,
          })
        }),
      0,
    )
  } catch (error) {
    const message = String((error as Error)?.message ?? error)
    if (message.includes('waiting for this project')) {
      throw new Error(
        `${message}\n` +
          `invariant: Two concurrent runs or a landing never share one task branch tree.\n` +
          renderRemedyLine({
            kind: 'edit',
            text: 'let the named holder finish, then repeat this dispatch',
          }),
      )
    }
    throw error
  }
}
