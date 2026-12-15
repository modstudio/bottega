// concern: task-branch
/**
 * Knows the project register, branch content status, and database reads. Must
 * not know transports, contracts, or routing.
 */

import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal as refusalValue, renderRefusal } from '../../../shared/refusal.ts'
import { db } from '../database/db.ts'
import { realpathOrSpelled } from '../git/checkout-identity.ts'
import { checkedOutWorktree, repoRootOf, targetGitEnvironment } from '../git/git-environment.ts'
import { forkPointOrThrow, isAncestor } from '../lineage/lineage-git.ts'
import type { Project } from '../project/projects.ts'
import { projectAt, projects } from '../project/projects.ts'
import { RefusalError } from '../refusal-error.ts'
import { runsClaimingWorktreePath } from '../resources/resource-claims.ts'
import { routingReviewRunEvidenceSql } from '../review/review-evidence-sql.ts'
import { TERMINAL_RUN_STATUS_SQL } from '../run/run-status.ts'
import type { TaskBranchNominatingRun } from '../run/run-types.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import {
  type PatchEquivalentForm,
  pullRequestCarriesKey,
  type TaskBranchPullRequestCheck,
} from './branch-state.ts'
import { resolveLandingTrunkTip } from './branch-trunk-tip.ts'
import {
  GH_TARGETED_MERGED_PR_LIMIT,
  type GitHubPullRequest,
  type MergedPullRequest,
  type PullRequestCommitCheck,
  type PullRequestListing,
  type PullRequestNameCheck,
  pullRequestCommitCheck,
  pullRequestNameCheck,
  targetedMergedPullRequests,
  targetedTaskBranchPullRequests,
} from './merged-pull-request.ts'

export type TaskBranchCandidate = {
  branch: string
  tip: string
  commitCount: number
  mergeBase: string
  projectId: string
  projectName: string
  nominatingRuns: TaskBranchNominatingRun[]
  trunk: string
  worktree: Worktree | null
  worktreeOwnerJob: string | null
}

/** Compose the operator remedy when an architect landing tree owns the reused branch. */
export function taskBranchLandingTreeRefusal(
  refusal: {
    path: string
    branch: string
    ownerJob: string
  },
  heldTreeRemedy: string,
): string {
  return renderRefusal(
    refusalValue(
      'branch.task-branch-held-by-architect-tree',
      `refusing task branch ${refusal.branch}: it is checked out in architect-owned ${refusal.ownerJob} tree ${refusal.path}.`,
      {
        kind: 'edit',
        text:
          `continue the work yourself in architect tree ${refusal.path}, or ${heldTreeRemedy}, ` +
          `then retry the same ${PLATFORM_SLUG} run start … --continue ${refusal.branch}`,
      },
    ),
  )
}

export type TaskBranchRunRow = {
  record_id: string
  number: number
  parent_run_record_id: string | null
  branch: string
  launch_base: string | null
}

export function taskBranchRunRow(run: {
  record_id: string
  number: number
  parent_run_record_id: string | null
  branch: string | null
  launch_base: string | null
}): TaskBranchRunRow {
  return { ...run, branch: run.branch! }
}

type ResolvedTaskBranchRunRow = TaskBranchRunRow & {
  session_id: string | null
  worktree: string | null
  worktree_source: string | null
  job: string
}

function nominatingRuns(rows: ResolvedTaskBranchRunRow[]): TaskBranchNominatingRun[] {
  return rows.map((row) => ({ record_id: row.record_id, sessionId: row.session_id }))
}

type TaskBranchWorktreeOwnerRow = {
  record_id: string
  worktree: string
  worktree_source: string | null
  job: string
  status: string
}

export type TaskBranchLandingDecision =
  | { action: 'skip'; number?: number }
  | { action: 'keep' }
  | { action: 'refuse'; cause: 'unknown'; reason: string; branch: string; tip: string }
  | {
      action: 'refuse'
      cause: 'closed-unmerged'
      pullRequest: number
      branch: string
      tip: string
    }

export type TaskBranchLandingRefusal = Extract<TaskBranchLandingDecision, { action: 'refuse' }>

export class TaskBranchLandingRefusalError extends RefusalError {
  readonly refusal: TaskBranchLandingRefusal

  constructor(refusal: TaskBranchLandingRefusal, trunk: string) {
    super(
      refusalValue(
        'branch.task-branch-landing-refused',
        taskBranchLandingRefusalMessage(refusal, trunk),
      ),
    )
    this.refusal = refusal
  }
}

/** Compose the operator-facing remedy after the landing decision refuses reuse. */
export function taskBranchLandingRefusalMessage(
  refusal: TaskBranchLandingRefusal,
  trunk: string,
): string {
  const reason =
    refusal.cause === 'closed-unmerged'
      ? `pull request #${refusal.pullRequest} was closed without merge`
      : `GitHub landing check could not complete: ${refusal.reason}`
  return (
    `refusing task branch ${refusal.branch} tip ${refusal.tip}: ` +
    `${reason}; ` +
    `rerun with --base ${refusal.branch} to continue from its content, ` +
    `or --base ${trunk} to start over`
  )
}

/** Decide whether dispatch may reuse one observed task branch. */
export function decideTaskBranchLanding(input: {
  branch: string
  tip: string
  localCheck: PatchEquivalentForm | null
  pullRequestCheck: TaskBranchPullRequestCheck
}): TaskBranchLandingDecision {
  if (input.localCheck) return { action: 'skip' }
  if (input.pullRequestCheck.state === 'landed') {
    return { action: 'skip', number: input.pullRequestCheck.number }
  }
  if (input.pullRequestCheck.state === 'unknown') {
    return {
      action: 'refuse',
      cause: 'unknown',
      reason: input.pullRequestCheck.reason,
      branch: input.branch,
      tip: input.tip,
    }
  }
  if (input.pullRequestCheck.state === 'closed-unmerged') {
    return {
      action: 'refuse',
      cause: 'closed-unmerged',
      pullRequest: input.pullRequestCheck.number,
      branch: input.branch,
      tip: input.tip,
    }
  }
  return { action: 'keep' }
}

/** Decide the targeted GitHub evidence without performing either listing or Git check. */
export function decideTaskBranchPullRequestCheck(input: {
  nameListing: PullRequestListing
  commitListing: PullRequestListing
  nameCheck: PullRequestNameCheck<GitHubPullRequest>
  commitCheck: PullRequestCommitCheck
}): TaskBranchPullRequestCheck {
  if (input.nameCheck && 'error' in input.nameCheck) {
    return { state: 'unknown', reason: input.nameCheck.error }
  }
  if (input.nameCheck && 'pullRequest' in input.nameCheck && input.nameCheck.containsTip) {
    const pullRequest = input.nameCheck.pullRequest
    if (pullRequest.state === 'MERGED' && pullRequest.mergedAt !== null) {
      return {
        state: 'landed',
        landedBy: 'name',
        number: pullRequest.number,
        pullRequest: { ...pullRequest, state: 'MERGED', mergedAt: pullRequest.mergedAt },
      }
    }
  }
  if (input.commitCheck && 'error' in input.commitCheck) {
    return { state: 'unknown', reason: input.commitCheck.error }
  }
  if (input.commitCheck && 'number' in input.commitCheck) {
    return { state: 'landed', landedBy: 'pr-commits', number: input.commitCheck.number }
  }
  if (input.nameListing.truncated || input.commitListing.truncated) {
    return {
      state: 'unknown',
      reason:
        `targeted merged pull-request listing reached ${GH_TARGETED_MERGED_PR_LIMIT} entries ` +
        'and may be truncated',
    }
  }
  if (input.nameListing.pullRequests.some((pullRequest) => pullRequest.state === 'OPEN')) {
    return { state: 'unmatched' }
  }
  const closed = input.nameListing.pullRequests.find(
    (pullRequest) => pullRequest.state === 'CLOSED',
  )
  if (
    closed &&
    input.nameListing.pullRequests.every((pullRequest) => pullRequest.state === 'CLOSED')
  ) {
    return { state: 'closed-unmerged', number: closed.number }
  }
  return { state: 'unmatched' }
}

/** Observe whether a merged exact-head pull request contains one task branch's content. */
export function taskBranchPullRequestCheck(input: {
  project: Project
  launchKey: string
  branch: string
  tip: string
  headMatch: 'exact-head-contains-tip'
}): TaskBranchPullRequestCheck {
  let nameListing: ReturnType<typeof targetedTaskBranchPullRequests>
  try {
    nameListing = targetedTaskBranchPullRequests(input.project, input.branch)
  } catch (error) {
    if (error instanceof Error && error.name === 'BoundExceededError') throw error
    return { state: 'unknown', reason: error instanceof Error ? error.message : String(error) }
  }
  const namePullRequests = nameListing.pullRequests
  const fetched = new Map<number, string | null>()
  const nameCheck = pullRequestNameCheck(
    input.project,
    namePullRequests.filter((pullRequest) => pullRequest.state === 'MERGED'),
    input.branch,
    input.tip,
    fetched,
  )
  if ((nameCheck && 'error' in nameCheck) || nameCheck?.containsTip) {
    return decideTaskBranchPullRequestCheck({
      nameListing,
      commitListing: { pullRequests: [], truncated: false },
      nameCheck,
      commitCheck: null,
    })
  }
  let commitListing: PullRequestListing<MergedPullRequest>
  try {
    commitListing =
      input.launchKey === 'unkeyed'
        ? { pullRequests: [], truncated: false }
        : targetedMergedPullRequests(input.project, { search: input.launchKey })
  } catch (error) {
    if (error instanceof Error && error.name === 'BoundExceededError') throw error
    return { state: 'unknown', reason: error instanceof Error ? error.message : String(error) }
  }
  const commitPullRequests = commitListing.pullRequests.sort((left, right) =>
    (right.mergedAt ?? '').localeCompare(left.mergedAt ?? ''),
  )
  const commitCheck = pullRequestCommitCheck(
    input.project,
    commitPullRequests.filter((pullRequest) => pullRequestCarriesKey(pullRequest, input.launchKey)),
    input.tip,
    fetched,
  )
  return decideTaskBranchPullRequestCheck({
    nameListing,
    commitListing,
    nameCheck,
    commitCheck,
  })
}

export function taskBranchAlreadyLanded(input: {
  project: Project
  repoRoot: string
  launchKey: string
  branch: string
  tip: string
  trunk: string
  trunkTip: string
  mergeBase: string
}): boolean {
  const localCheck = taskBranchPatchEquivalent({
    cwd: input.repoRoot,
    trunkTip: input.trunkTip,
    branchTip: input.tip,
    mergeBase: input.mergeBase,
    commitMessage: `orchestrator task branch ${input.launchKey}`,
  })
  if (localCheck) return true
  const landing = decideTaskBranchLanding({
    branch: input.branch,
    tip: input.tip,
    localCheck,
    pullRequestCheck: taskBranchPullRequestCheck({
      ...input,
      headMatch: 'exact-head-contains-tip',
    }),
  })
  if (landing.action === 'refuse') {
    throw new TaskBranchLandingRefusalError(landing, input.trunk)
  }
  return landing.action === 'skip'
}

/** Whether a later explicit-base root moved the task's ownership to another branch. */
export function isTaskBranchSuperseded(branch: string, rows: readonly TaskBranchRunRow[]): boolean {
  const branchRunNumbers = rows.filter((row) => row.branch === branch).map((row) => row.number)
  if (branchRunNumbers.length === 0) return false
  const latestBranchRunNumber = Math.max(...branchRunNumbers)
  return rows.some(
    (row) =>
      row.number > latestBranchRunNumber &&
      row.parent_run_record_id === null &&
      row.launch_base !== null &&
      row.branch !== branch,
  )
}

function preferredTaskBranchAlias<T extends { branch: string }>(
  aliases: readonly T[],
  launchKey: string,
): T {
  const keyed = aliases.find((candidate) => candidate.branch === launchKey)
  if (keyed) return keyed
  let preferred = aliases[0]!
  for (const candidate of aliases) {
    if (candidate.branch < preferred.branch) preferred = candidate
  }
  return preferred
}

/** Drop strict-ancestor tips and collapse equal-tip aliases to one live candidate. */
export function selectMaximalTaskBranchCandidates(
  candidates: readonly TaskBranchCandidate[],
  launchKey: string,
  containedTips: ReadonlySet<string>,
): TaskBranchCandidate[] {
  const live = candidates.filter((candidate) => !containedTips.has(candidate.tip))
  const selected: TaskBranchCandidate[] = []
  const seenTips = new Set<string>()
  for (const candidate of live) {
    if (seenTips.has(candidate.tip)) continue
    seenTips.add(candidate.tip)
    selected.push(
      preferredTaskBranchAlias(
        live.filter((alias) => alias.tip === candidate.tip),
        launchKey,
      ),
    )
  }
  return selected
}

function taskBranchGitReconciliationRemedies(candidates: readonly TaskBranchCandidate[]): string {
  return candidates
    .map((kept) => {
      const deletions = candidates
        .filter((candidate) => candidate !== kept)
        .map((candidate) => `    git branch -d ${candidate.branch}`)
        .join('\n')
      return `  To keep ${kept.branch}:\n    merge the other tips into ${kept.branch}, or\n${deletions}`
    })
    .join('\n')
}

function taskBranchScoreVoidRemedies(
  launchKey: string,
  candidates: readonly TaskBranchCandidate[],
): string {
  return candidates
    .map((kept) => {
      const voidCommands = candidates
        .filter((candidate) => candidate !== kept)
        .flatMap((candidate) => candidate.nominatingRuns.map((run) => run.record_id))
        .map(
          (id) =>
            `    ${PLATFORM_SLUG} score ${id} --void --note "not the live ${launchKey} branch"`,
        )
        .join('\n')
      return `  To keep ${kept.branch}:\n${voidCommands}`
    })
    .join('\n')
}

/** Compose the operator-facing remedy when more than one maximal task branch remains. */
export function taskBranchAmbiguityRefusal(
  launchKey: string,
  trunk: string,
  candidates: readonly TaskBranchCandidate[],
): string {
  const detail = candidates
    .map(
      (candidate) => `  ${candidate.branch} tip ${candidate.tip} commits ${candidate.commitCount}`,
    )
    .join('\n')
  return (
    `refusing task branch resolution for ${launchKey}: more than one branch carries content not on ${trunk}\n` +
    `${detail}\n` +
    `invariant: A task owns one branch.\n` +
    `Reconcile in Git so one branch contains the intended content, then retry resolution.\n` +
    '`git branch -d` compares at the current tip and refuses an unmerged branch; do not use -D.\n' +
    `${taskBranchGitReconciliationRemedies(candidates)}\n` +
    `Void a nominating score only when that run's branch claim itself is false or stale:\n` +
    `${taskBranchScoreVoidRemedies(launchKey, candidates)}`
  )
}

export function taskBranchCandidacySql(runAlias = 'candidate'): string {
  return (
    `${runAlias}.status <> 'stopped' AND ` + `COALESCE(${runAlias}.failure_kind, '') <> 'abandoned'`
  )
}

const PATCH_EQUIVALENCE_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Patch Equivalence',
  GIT_AUTHOR_EMAIL: 'patch-equivalence@orchestrator.invalid',
  GIT_COMMITTER_NAME: 'Patch Equivalence',
  GIT_COMMITTER_EMAIL: 'patch-equivalence@orchestrator.invalid',
} as const

function taskBranchGit(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv = targetGitEnvironment(cwd),
  conflictIsNotLanded = false,
): string {
  const p = startBoundedSync(['git', '-C', cwd, ...args], { budget: 'git-plumbing', env })
  if (conflictIsNotLanded && p.exitCode === 1) return ''
  if (p.exitCode !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed while resolving the task branch: ` +
        (p.stderr.toString().trim() || `exit ${p.exitCode}`),
    )
  }
  return p.stdout.toString().trim()
}

/** Whether merging the branch tip into trunk would leave the trunk tree unchanged. */
export function taskBranchContentLanded(input: {
  cwd: string
  trunkTip: string
  branchTip: string
}): boolean {
  const trunkTree = taskBranchGit(input.cwd, ['rev-parse', '--verify', `${input.trunkTip}^{tree}`])
  return (
    taskBranchGit(
      input.cwd,
      ['merge-tree', '--write-tree', input.trunkTip, input.branchTip],
      targetGitEnvironment(input.cwd),
      true,
    ) === trunkTree
  )
}

/** Exit zero is true, exit one is false; any other exit throws naming the command. */
export function taskBranchIsAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  const answer = isAncestor(cwd, ancestor, descendant)
  if (answer.kind === 'yes') return true
  if (answer.kind === 'no') return false
  throw new Error(`${answer.reason}; establish it with ${answer.establishingCommand}`)
}

function resolvedTaskBranchWorktree(input: {
  repoRoot: string
  projectId: string
  branch: string
  tip: string
  path: string | null
}): { worktree: Worktree | null; ownerJob: string | null } {
  if (!input.path) return { worktree: null, ownerJob: null }
  const owners = db()
    .query(
      `SELECT record_id,worktree,worktree_source,job,status
         FROM run
        WHERE project_record_id=? AND worktree IS NOT NULL
        ORDER BY CASE WHEN status IN ${TERMINAL_RUN_STATUS_SQL} THEN 1 ELSE 0 END, number DESC`,
    )
    .all(input.projectId) as TaskBranchWorktreeOwnerRow[]
  const owner = owners.find(
    (row) => row.worktree && realpathOrSpelled(row.worktree) === realpathOrSpelled(input.path!),
  )
  const claimOwner = owner ? null : runsClaimingWorktreePath(db(), input.path)[0]
  const source = owner?.worktree_source
  return {
    worktree: {
      path: input.path,
      branch: input.branch,
      base: input.tip,
      repoRoot: input.repoRoot,
      source:
        source === 'recipe' ||
        source === 'git' ||
        source === 'clone' ||
        source === 'readonly_recipe'
          ? source
          : undefined,
      // Null records that this run attached; it did not mint the task branch.
      mintedBranch: null,
    },
    ownerJob: owner?.job ?? claimOwner?.job ?? null,
  }
}

/** Tips that are a strict ancestor of another candidate tip. Equal tips are not contained. */
export function taskBranchContainedTips(
  tips: readonly string[],
  isAncestor: (ancestor: string, descendant: string) => boolean,
): Set<string> {
  const unique = [...new Set(tips)]
  const contained = new Set<string>()
  for (const tip of unique) {
    for (const other of unique) {
      if (tip === other) continue
      if (isAncestor(tip, other)) contained.add(tip)
    }
  }
  return contained
}

/** Which existing task-branch landing shape, if any, is already present on trunk. */
export function taskBranchPatchEquivalent(input: {
  cwd: string
  trunkTip: string
  branchTip: string
  mergeBase: string
  commitMessage: string
}): PatchEquivalentForm | null {
  const individual = taskBranchGit(input.cwd, ['cherry', input.trunkTip, input.branchTip])
  if (!individual.split('\n').some((line) => line.startsWith('+ '))) return 'commits'
  const tree = taskBranchGit(input.cwd, ['rev-parse', '--verify', `${input.branchTip}^{tree}`])
  const squash = taskBranchGit(
    input.cwd,
    ['commit-tree', tree, '-p', input.mergeBase, '-m', input.commitMessage],
    { ...targetGitEnvironment(input.cwd), ...PATCH_EQUIVALENCE_GIT_IDENTITY },
  )
  const cherry = taskBranchGit(input.cwd, ['cherry', input.trunkTip, squash])
  return cherry.split('\n').some((line) => line.startsWith('+ ')) ? null : 'squash'
}

export function resolveTaskBranchCandidates(cwd: string, launchKey: string): TaskBranchCandidate[] {
  const repoRoot = repoRootOf(cwd)
  const project =
    projectAt(cwd) ??
    (repoRoot
      ? (projects().find(
          (candidate) => realpathOrSpelled(candidate.path) === realpathOrSpelled(repoRoot),
        ) ?? null)
      : null)
  if (!project || !repoRoot) return []
  const rows = db()
    .query(
      `WITH candidate AS (SELECT run.*, run.record_id AS run_record_id FROM run)
     SELECT candidate.number, candidate.record_id, candidate.parent_run_record_id, candidate.branch,
            candidate.launch_base, candidate.session_id, candidate.worktree,
            candidate.worktree_source, candidate.job
       FROM candidate
      WHERE candidate.launch_key=?
        AND candidate.project_record_id=?
        AND candidate.branch IS NOT NULL
        AND ${taskBranchCandidacySql('candidate')}
        AND ${routingReviewRunEvidenceSql('candidate', 'candidate')}
      ORDER BY candidate.number`,
    )
    .all(launchKey, project.recordId) as ResolvedTaskBranchRunRow[]
  if (rows.length === 0) return []

  const trunk = project.settings.trunk?.trim()
  if (!trunk) {
    throw new Error(
      `project ${project.name} has no trunk configured; task branch content cannot be resolved`,
    )
  }

  const byBranch = new Map<string, typeof rows>()
  for (const row of rows) byBranch.set(row.branch, [...(byBranch.get(row.branch) ?? []), row])
  const ancestry = isAncestor.bind(null, repoRoot)
  const trunkTip = resolveLandingTrunkTip(trunk, taskBranchGit.bind(null, repoRoot), ancestry)
  const candidates: TaskBranchCandidate[] = []
  const liveBranches = [...byBranch].filter(([branch]) => !isTaskBranchSuperseded(branch, rows))
  for (const [branch, branchRows] of liveBranches) {
    let tip: string
    try {
      tip = taskBranchGit(repoRoot, [
        'rev-parse',
        '--verify',
        '--end-of-options',
        `refs/heads/${branch}^{commit}`,
      ])
    } catch {
      continue
    }
    const mergeBase = forkPointOrThrow(repoRoot, trunkTip, tip)
    const commitCount = Number(
      taskBranchGit(repoRoot, ['rev-list', '--count', `${mergeBase}..${tip}`]),
    )
    if (!Number.isSafeInteger(commitCount) || commitCount < 1) continue

    if (
      taskBranchAlreadyLanded({
        project,
        repoRoot,
        launchKey,
        branch,
        tip,
        trunk,
        trunkTip,
        mergeBase,
      })
    )
      continue

    const path = checkedOutWorktree(repoRoot, branch)
    const resolvedWorktree = resolvedTaskBranchWorktree({
      repoRoot,
      projectId: project.recordId,
      branch,
      tip,
      path,
    })
    candidates.push({
      branch,
      tip,
      commitCount,
      mergeBase,
      projectId: project.recordId,
      projectName: project.name,
      nominatingRuns: nominatingRuns(branchRows),
      trunk,
      worktree: resolvedWorktree.worktree,
      worktreeOwnerJob: resolvedWorktree.ownerJob,
    })
  }

  return selectMaximalTaskBranchCandidates(
    candidates,
    launchKey,
    taskBranchContainedTips(
      candidates.map((candidate) => candidate.tip),
      (ancestor, descendant) => taskBranchIsAncestor(repoRoot, ancestor, descendant),
    ),
  )
}

export function resolveTaskBranch(cwd: string, launchKey: string): TaskBranchCandidate | null {
  const maximal = resolveTaskBranchCandidates(cwd, launchKey)
  if (maximal.length === 0) return null
  if (maximal.length === 1) return maximal[0]!
  throw new Error(taskBranchAmbiguityRefusal(launchKey, maximal[0]!.trunk, maximal))
}

/** Compose the dispatch notice for deliberate reuse of an unlanded task branch. */
export function taskBranchReuseNotice(candidate: TaskBranchCandidate): string {
  return (
    `! continuing task branch ${candidate.branch} at tip ${candidate.tip} ` +
    `(runs ${candidate.nominatingRuns.map((run) => run.record_id).join(', ')}); ` +
    `use --base ${candidate.trunk} to start over`
  )
}

export function taskBranchCandidateNotice(
  candidates: readonly TaskBranchCandidate[],
): string | null {
  if (candidates.length === 0) return null
  return [
    '! existing unlanded task branches:',
    ...candidates.map(
      (candidate) =>
        `  ${candidate.branch} at tip ${candidate.tip}; --continue ${candidate.branch}`,
    ),
  ].join('\n')
}

export function selectContinuedTaskBranch(
  candidates: readonly TaskBranchCandidate[],
  key: string,
  branch: string,
): TaskBranchCandidate {
  const candidate = candidates.find((item) => item.branch === branch)
  if (!candidate) {
    throw new RefusalError(
      refusalValue(
        'branch.continue-not-live-unlanded',
        `refusing --continue ${branch}: it is not a live, unlanded branch for task ${key}`,
        {
          kind: 'edit',
          text: `name a live, unlanded branch for task ${key} with --continue, or run without --continue to start a fresh branch`,
        },
      ),
    )
  }
  return candidate
}
