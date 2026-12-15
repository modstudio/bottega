// concern: branch-landing-refusals
/** Knows the refusals for recording a branch landing, one builder and one code per condition; it must not know pull requests, branches or stores. */
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'

/** The refusal for pull request evidence that does not prove the landing; `reason` is the verification's reason. */
export function branchLandingEvidenceRefusal(reason: string): RefusalError {
  return new RefusalError(
    refusal('branch.landing-evidence-rejected', `refusing to record landing: ${reason}`, {
      kind: 'edit',
      text: 'make the named change on the pull request, then record the landing again',
    }),
  )
}

/** The refusal for a pull request that reports no head commit. */
export function branchLandingNoHeadRefusal(number: number): RefusalError {
  return new RefusalError(
    refusal(
      'branch.landing-pr-no-head',
      `refusing to record landing: PR #${number} has no headRefOid`,
      {
        kind: 'edit',
        text: `wait until pull request ${number} reports its head commit, then record the landing again`,
      },
    ),
  )
}

/** The refusal for a local branch tip the automatic landing repair will not use; `reason` is the decision's reason. */
export function branchLandingTipSkippedRefusal(reason: string): RefusalError {
  return new RefusalError(
    refusal('branch.landing-tip-skipped', `refusing to record landing: ${reason}`, {
      kind: 'edit',
      text: 'make the local branch tip and the pull request head agree, then record the landing again',
    }),
  )
}

/** The refusal for a landing with neither a local branch ref nor a pull request head commit. */
export function branchLandingNoTipRefusal(number: number, branch: string): RefusalError {
  return new RefusalError(
    refusal(
      'branch.landing-no-tip',
      `refusing to record landing: neither local branch ref ${branch} nor PR #${number} headRefOid is available`,
      {
        kind: 'edit',
        text: `run git fetch origin pull/${number}/head:refs/heads/${branch} and record the landing again`,
      },
    ),
  )
}
