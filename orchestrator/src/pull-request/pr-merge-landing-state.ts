// concern: pull-request merge
/** Resolves the remote landing tip and its fork point without collapsing Git failure. */

import { forkPoint } from '../lineage/lineage-git.ts'
import { pullRequestCommandFailure, successfulPullRequestCommand } from './pr-merge-command.ts'

export function pullRequestLandingState(
  cwd: string,
  headCommit: string,
  landingBranch: string,
): { remoteLandingTip: string; mergeBase: string } {
  successfulPullRequestCommand(
    cwd,
    ['git', 'fetch', 'origin', landingBranch],
    'remote landing-branch fetch',
  )
  const remote = `refs/remotes/origin/${landingBranch}`
  const remoteLandingTip = successfulPullRequestCommand(
    cwd,
    ['git', 'rev-parse', '--verify', `${remote}^{commit}`],
    'remote landing-branch lookup',
  )
  const answer = forkPoint(cwd, headCommit, remote)
  if (answer.kind === 'found') return { remoteLandingTip, mergeBase: answer.commit }
  const detail =
    answer.kind === 'unrelated'
      ? `git merge-base ${headCommit} ${remote} found no common ancestor`
      : `${answer.reason}; establish it with ${answer.establishingCommand}`
  throw pullRequestCommandFailure('landing merge-base lookup', detail)
}
