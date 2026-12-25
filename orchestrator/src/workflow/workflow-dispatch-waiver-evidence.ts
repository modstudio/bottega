// concern: workflow-dispatch-waiver-evidence
/** Gathers declarative dispatch-waiver facts from their canonical review decisions. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { lineageHasUnresolvedFindings } from '../review/review-continuation-findings.ts'
import { measureChangeGroup } from '../review/review-group.ts'
import { readCommitsPastLanding } from './workflow-compose-branch.ts'
import {
  resolveBranchUnderReview,
  reviewOwedArgumentRemedy,
} from './workflow-review-owed-checkout.ts'
import type { DispatchWaiverFact } from './workflow-run-obligation.ts'

export type DispatchWaiverEvidence =
  | { action: 'allow'; facts: DispatchWaiverFact[] }
  | { action: 'refuse'; message: string }

const refusal = (condition: string): DispatchWaiverEvidence => ({
  action: 'refuse',
  message: `no-accepted-findings cannot be established: ${condition}; ${reviewOwedArgumentRemedy}`,
})

export function gatherNoAcceptedFindingsFact(
  projectName: string,
  args: Record<string, string>,
  database: Database,
  runBranch: string | null,
): DispatchWaiverEvidence {
  const resolved = resolveBranchUnderReview(projectName, args, database, runBranch)
  if (resolved.action === 'refuse') {
    if (resolved.kind === 'project')
      return refusal(
        `${resolved.condition}; register it with project add <path> --name ${projectName}`,
      )
    return refusal(resolved.condition)
  }
  const measured = measureChangeGroup(resolved.cwd, resolved.project, resolved.branch, resolved.tip)
  if (!measured)
    return refusal(`could not measure the current change group for branch ${resolved.branch}`)
  return {
    action: 'allow',
    facts: lineageHasUnresolvedFindings(database, measured.group) ? [] : ['no-accepted-findings'],
  }
}

/** `condition` says why the fact does not hold; absent when no branch was named at all. */
export type ChangeBuiltEvidence = { facts: DispatchWaiverFact[]; condition?: string }

export function gatherChangeBuiltFact(
  projectName: string,
  args: Record<string, string>,
  database: Database,
  runBranch: string | null,
): ChangeBuiltEvidence {
  if (!(args.branch?.trim() || args.worktree?.trim() || runBranch)) return { facts: [] }
  const unmet = (condition: string): ChangeBuiltEvidence => ({ facts: [], condition })
  const resolved = resolveBranchUnderReview(projectName, args, database, runBranch)
  if (resolved.action === 'refuse')
    return unmet(`change-built cannot be established: ${resolved.condition}`)
  const landingBranch = resolved.project.settings.trunk?.trim()
  if (!landingBranch)
    return unmet(
      `change-built cannot be established: project ${projectName} declares no landing branch; ` +
        `run \`${PLATFORM_SLUG} project set ${projectName} --settings '{"trunk":"<branch>"}'\``,
    )
  const commits = readCommitsPastLanding(resolved.cwd, resolved.tip, landingBranch)
  if (commits === null)
    return unmet(
      `change-built cannot be established: could not count the commits of branch ` +
        `${resolved.branch} past ${landingBranch}`,
    )
  if (commits === 0) return unmet(`branch ${resolved.branch} holds no commit past ${landingBranch}`)
  return { facts: ['change-built'] }
}
