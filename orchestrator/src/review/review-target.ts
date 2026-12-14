// concern: review-target
/**
 * Knows the project register, worktree base rules, and branch refs. Must not
 * know transports, database write paths, contracts, or routing.
 */
import { basename } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import {
  branchOf,
  contentTree,
  gitContext,
  reviewChangedPaths,
  targetGitEnvironment,
} from '../git/git-environment.ts'
import { forkPoint, isAncestor } from '../lineage/lineage-git.ts'
import { projectAt, recordedReviewBranch, resolveBranchRef } from '../project/projects.ts'
import { resolveBase } from '../worktree/worktree-caller.ts'

const EXPLICIT_REVIEW_JOBS = new Set(['review-lens', 'safety', 'craft'])

export function takesReviewTarget(jobName: string): boolean {
  return EXPLICIT_REVIEW_JOBS.has(jobName)
}

/** Bind a resolved explicit-review target into the reviewer's job instructions. */
export function reviewArtifactBlock(target: {
  branch?: string | null
  commit: string
  base: string
}): string {
  return [
    'REVIEW ARTIFACT',
    ...(target.branch ? [`Branch: ${target.branch}`] : []),
    `HEAD: ${target.commit}`,
    `Base: ${target.base}`,
    '',
    "The checkout's HEAD is the artifact under review, and the change is Base..HEAD. " +
      'Do not select another commit because a commit message, a run id, or caller text names one. ' +
      'Set provenance.reviewed_commit to the full hash of the checkout HEAD you inspected.',
  ].join('\n')
}

/** Prefer the last-fetched trunk when it exists; otherwise use the local trunk. */
export function reviewTrunkRef(remoteTrackingRefExists: boolean, trunk: string): string {
  return remoteTrackingRefExists ? `origin/${trunk}` : trunk
}

/** Probe whether the last-fetched remote-tracking ref exists. */
export function reviewRemoteTrunkRefExists(
  trunk: string,
  probe: (args: string[]) => boolean,
): boolean {
  return probe(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${trunk}`])
}

/** Run a git probe whose result is determined only by its exit code. */
export function spawnGitProbe(cwd: string): (args: string[]) => boolean {
  return (args) =>
    startBoundedSync(['git', '-C', cwd, ...args], {
      budget: 'git-plumbing',
      env: targetGitEnvironment(cwd),
    }).exitCode === 0
}

export type ReviewTargetRefDecision =
  | { kind: 'branch'; ref: string }
  | { kind: 'commit'; ref: string }
  | { kind: 'refuse'; message: string }

export type ResolvedReviewTarget = { branch: string; commit: string; base: string }

/** Resolve a commit target to the real branch whose review history it extends. */
export function decideCommitReviewBranch(input: {
  reviewRef: string
  commit: string
  launchKey: string | null | undefined
  recordedBranch: string | null
  callerBranch: string | null
  callerBranchContainsCommit: boolean
}): string {
  if (input.recordedBranch) return input.recordedBranch
  if (input.callerBranch && input.callerBranchContainsCommit) return input.callerBranch
  throw new Error(
    `--review ${input.reviewRef} names commit ${input.commit.slice(0, 8)}, which no recorded run ` +
      `of ${input.launchKey?.trim() || '(no task key)'} and no branch of this tree contains ` +
      `(caller: ${input.callerBranch ?? 'detached HEAD'}); dispatch with --review <branch>`,
  )
}

/** Select a local branch, its fetched origin branch, or an already-present commit object. */
export function reviewTargetRef(input: {
  reviewRef: string
  branch: string
  localBranchExists: boolean
  remoteBranchExists: boolean
  commitExists: boolean
}): ReviewTargetRefDecision {
  if (input.localBranchExists) return { kind: 'branch', ref: `refs/heads/${input.branch}` }
  if (input.remoteBranchExists) {
    return { kind: 'branch', ref: `refs/remotes/origin/${input.branch}` }
  }
  if (input.commitExists) return { kind: 'commit', ref: input.branch }
  if (input.reviewRef.includes('..')) {
    return {
      kind: 'refuse',
      message:
        `cannot resolve --review ${input.reviewRef}: a commit range is not a review target; ` +
        'cleared by: pass a branch, run id or single revision',
    }
  }
  return {
    kind: 'refuse',
    message:
      `cannot resolve --review ${input.reviewRef}: neither refs/heads/${input.branch} nor ` +
      `refs/remotes/origin/${input.branch} exists, and ${input.branch} is not a local commit; ` +
      `cleared by: git fetch origin ${input.branch}`,
  }
}

/** Landing-branch merge-base of a reviewed tip. Shared by tier, dispatch, and admission. */
export function resolveReviewBase(cwd: string, tip: string, trunk: string): string | null {
  const remoteTrackingRefExists = reviewRemoteTrunkRefExists(trunk, spawnGitProbe(cwd))
  const trunkCommit = resolveBase(cwd, `${reviewTrunkRef(remoteTrackingRefExists, trunk)}^{commit}`)
  const answer = forkPoint(cwd, tip, trunkCommit)
  if (answer.kind === 'found') return answer.commit
  if (answer.kind === 'unrelated') return null
  throw new Error(`${answer.reason}; establish it with ${answer.establishingCommand}`)
}

export function emptyReviewCondition(
  commit: string,
  base: string,
  ref: string,
  trunk: string,
): string | null {
  if (commit !== base) return null
  return `${ref} resolves to ${commit.slice(0, 8)}, which is already on ${trunk}, so there is no change to review`
}

export function emptyReviewRefusal(
  commit: string,
  base: string,
  ref: string,
  trunk: string,
): string | null {
  const condition = emptyReviewCondition(commit, base, ref, trunk)
  if (!condition) return null
  return (
    `refused: --review ${condition}. Pass the branch under review (the ref whose commits are not ` +
    `on ${trunk}), not its base.`
  )
}

export function implicitReviewRefusal(input: {
  changedPathCount: number | null
  carry: boolean
  trunk: string
  base: string
  head: string
  measuredCwd: string
  callerChoseCwd: boolean
}): string | null {
  if (input.changedPathCount === null || input.changedPathCount > 0) return null
  const carryRemedy = input.carry ? '--carry with uncommitted work' : '--carry for uncommitted work'
  if (input.callerChoseCwd) {
    return (
      `refused: implicit review target ${input.base.slice(0, 8)}..${input.head.slice(0, 8)} ` +
      `against ${input.trunk} in ${input.measuredCwd} has no changed paths. Pass ` +
      `--review <branch under review>, or ${carryRemedy}. Prompt text does not select the artifact.`
    )
  }
  return (
    `refused: implicit review target ${input.base.slice(0, 8)}..${input.head.slice(0, 8)} ` +
    `against ${input.trunk} has no changed paths. Pass --review <branch under review>, or ` +
    `--cwd <worktree of the change>, or ${carryRemedy}. Prompt text does not select the artifact.`
  )
}

/** Measure an implicit findings target exactly as its eventual run will. */
export function measureImplicitReviewTarget(
  cwd: string,
  carry: boolean,
): {
  changedPathCount: number
  carry: boolean
  trunk: string
  base: string
  head: string
  measuredCwd: string
} | null {
  const trunk = projectAt(cwd)?.settings.trunk?.trim()
  if (!trunk) return null
  try {
    const root = gitContext(cwd, 'rev-parse', '--show-toplevel')
    if (!root) return null
    const head = resolveBase(root, 'HEAD')
    const base = resolveReviewBase(root, head, trunk)
    if (!base) return null
    const inputTree = carry ? contentTree(root) : head
    return {
      changedPathCount: reviewChangedPaths(root, base, inputTree).length,
      carry,
      trunk,
      base,
      head,
      measuredCwd: root,
    }
  } catch {
    return null
  }
}

/** Coverage base for a findings job dispatched without --review. Null if unmeasurable. */
function implicitReviewCoverageBase(cwd: string): string | null {
  const trunk = projectAt(cwd)?.settings.trunk?.trim()
  if (!trunk) return null
  try {
    const commit = resolveBase(cwd, 'HEAD')
    return resolveReviewBase(cwd, commit, trunk)
  } catch {
    return null
  }
}

/** Branch claim for a findings job dispatched without --review. */
export function implicitReviewBranch(cwd: string): string | null {
  return implicitReviewBranchFrom(branchOf(cwd), projectAt(cwd)?.settings.trunk?.trim() ?? null)
}

export function implicitReviewBranchFrom(
  branch: string | null,
  trunk: string | null,
): string | null {
  return branch && branch !== trunk ? branch : null
}

export function implicitReviewClaim(
  cwd: string,
  hasExplicitTarget: boolean,
  findings: boolean,
): { branch: string | null; coverageBase: string | null; findings: boolean } {
  if (hasExplicitTarget || !findings) return { branch: null, coverageBase: null, findings }
  return {
    branch: implicitReviewBranch(cwd),
    coverageBase: implicitReviewCoverageBase(cwd),
    findings,
  }
}

export function resolveReviewTarget(
  jobName: string,
  cwd: string,
  reviewRef?: string,
  carry = false,
  launchKey?: string,
): ResolvedReviewTarget | null {
  if (reviewRef === undefined) return null
  if (!takesReviewTarget(jobName)) {
    throw new Error('--review is only valid for review-lens, safety, and craft')
  }
  // Review jobs never write, so their tree is the detached read-only one
  // (readonly_create or plain git), never worktree.create: the writing recipe's
  // placeholders and detached support are irrelevant here.
  const project = projectAt(cwd)
  const resolved = resolveBranchRef(reviewRef)
  const probe = spawnGitProbe(cwd)
  const targetRef = reviewTargetRef({
    reviewRef,
    branch: resolved.branch,
    localBranchExists: probe(['show-ref', '--verify', '--quiet', `refs/heads/${resolved.branch}`]),
    remoteBranchExists: probe([
      'show-ref',
      '--verify',
      '--quiet',
      `refs/remotes/origin/${resolved.branch}`,
    ]),
    commitExists: probe([
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${resolved.branch}^{commit}`,
    ]),
  })
  if (targetRef.kind === 'refuse') throw new Error(targetRef.message)
  const commit = resolveBase(cwd, `${targetRef.ref}^{commit}`)
  const callerBranch = branchOf(cwd)
  const branch =
    targetRef.kind === 'commit'
      ? decideCommitReviewBranch({
          reviewRef,
          commit,
          launchKey,
          recordedBranch: project
            ? recordedReviewBranch(project.recordId, commit, launchKey)
            : null,
          callerBranch,
          callerBranchContainsCommit: (() => {
            if (!callerBranch) return false
            const answer = isAncestor(cwd, commit, callerBranch)
            if (answer.kind === 'cannot-tell') {
              throw new Error(`${answer.reason}; establish it with ${answer.establishingCommand}`)
            }
            return answer.kind === 'yes'
          })(),
        })
      : resolved.branch
  if (carry && callerBranch !== branch) {
    throw new Error(
      `--review ${reviewRef} resolves to branch ${branch}, but --carry was requested from ` +
        `${callerBranch ?? '(detached HEAD)'}; run --carry from that branch's own worktree`,
    )
  }
  const trunk = project?.settings.trunk?.trim()
  if (!trunk) {
    throw new Error(
      `project ${project?.name ?? '(unregistered)'} has no trunk configured; ` +
        '--review needs one to measure the reviewed change',
    )
  }
  const base = resolveReviewBase(cwd, commit, trunk)
  if (!base) {
    throw new Error(`cannot find merge-base between review target ${branch} and trunk ${trunk}`)
  }
  const refusal = emptyReviewRefusal(commit, base, reviewRef, trunk)
  if (refusal) throw new Error(refusal)
  return { branch, commit, base }
}

export function implicitReviewWarning(cwd: string): string {
  const branch = branchOf(cwd) ?? '(detached HEAD)'
  const p = startBoundedSync(['git', '-C', cwd, 'rev-parse', '--verify', 'HEAD^{commit}'], {
    budget: 'git-plumbing',
    env: targetGitEnvironment(cwd),
  })
  const commit = p.exitCode === 0 ? p.stdout.toString().trim() : null
  return `reviewing ${branch} at ${commit?.slice(0, 8) ?? 'unknown'}; pass --review <branch> to be explicit`
}

/**
 * Find one recorded ticket key in a deliberate context name.
 *
 * A name with no matching key is silent. A name with two is silent too: choosing
 * between two real-looking addresses would be guessing, and a wrong attribution
 * is worse than null. Project prefixes narrow the candidates where the register
 * declares them; the worktree key pattern remains the final validity check.
 */
function keyIn(name: string, cwd: string): string | null {
  const project = projectAt(cwd)
  const prefixes = project?.settings.keyPrefixes
  const prefix = prefixes?.length
    ? `(?:${prefixes.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`
    : '[A-Z][A-Z0-9]+'
  const candidates =
    name
      .match(new RegExp(`(?:^|[^A-Z0-9])(${prefix}-[0-9]+)(?=$|[^A-Z0-9])`, 'g'))
      ?.map((candidate) => candidate.match(new RegExp(`(${prefix}-[0-9]+)`))?.[1])
      .filter((candidate): candidate is string => Boolean(candidate)) ?? []
  const keyPattern = project?.settings.worktree?.keyPattern ?? '^[A-Z][A-Z0-9]+-[0-9]+$'
  const valid = [
    ...new Set(candidates.filter((candidate) => new RegExp(keyPattern).test(candidate))),
  ]
  return valid.length === 1 ? valid[0]! : null
}

/** Attribution for a read-only root: worktree name first, then branch. */
function inferredReadOnlyKey(cwd: string): string | null {
  const top = gitContext(cwd, 'rev-parse', '--show-toplevel')
  const fromWorktree = top ? keyIn(basename(top), cwd) : null
  return fromWorktree ?? keyIn(branchOf(cwd) ?? '', cwd)
}

export function attributedLaunchKey(input: {
  writesJob: boolean
  key: string | undefined
  cwd: string
}): string | null {
  return input.writesJob ? (input.key ?? null) : (input.key ?? inferredReadOnlyKey(input.cwd))
}
