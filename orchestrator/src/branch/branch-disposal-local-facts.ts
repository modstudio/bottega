// concern: branch disposal local facts
/** Gathers the local Git facts required to dispose a hosted change branch. */

import { checkedOutWorktree, git, gitOk } from '../git/git-environment.ts'
import { isAncestor } from '../lineage/lineage-git.ts'
import type { Project } from '../project/projects.ts'
import { resolveLandingTrunkTip } from './branch-trunk-tip.ts'

export function localBranchDisposalFacts(
  project: Project,
  branch: string,
): { tip: string; commitsNotOnTrunk: number; checkedOut: boolean } | null {
  const tip = gitOk(['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], project.path)
  const trunk = project.settings.trunk?.trim() ?? ''
  if (!tip || !trunk) return null
  const trunkTip = resolveLandingTrunkTip(
    trunk,
    (args) => git(args, project.path),
    isAncestor.bind(null, project.path),
  )
  const commitsNotOnTrunk = Number(
    git(['rev-list', '--count', tip, '--not', trunkTip], project.path),
  )
  if (!Number.isSafeInteger(commitsNotOnTrunk) || commitsNotOnTrunk < 0)
    throw new Error(`git rev-list returned an invalid commit count for ${branch}`)
  return {
    tip,
    commitsNotOnTrunk,
    checkedOut: checkedOutWorktree(project.path, branch) !== null,
  }
}
