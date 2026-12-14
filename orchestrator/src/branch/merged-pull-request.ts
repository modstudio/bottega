// concern: merged-pull-request
import type { PullRequestView } from './pull-request-view.ts'

export type { PullRequestView } from './pull-request-view.ts'

/** Lists merged pull requests and checks whether branch content landed through one. */

import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { BoundExceededError, budgetForArgv } from '../../../shared/call-budgets.ts'
import type { GitHubTokenEnvironment } from '../config/github-token.ts'
import { targetGitEnvironment } from '../git/git-environment.ts'
import { forkPoint } from '../lineage/lineage-git.ts'
import type { Project } from '../project/projects.ts'

export const GH_MERGED_PR_LIMIT = 1000
export const GH_TARGETED_MERGED_PR_LIMIT = 100

export type GitHubPullRequest = {
  number: number
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  headRefName: string
  headRefOid: string
  title: string
  mergeCommit: { oid: string } | null
  mergedAt: string | null
}

export type MergedPullRequest = GitHubPullRequest & { state: 'MERGED'; mergedAt: string }

export type PullRequestCommitCheck = { number: number } | { error: string } | null

type PullRequestHead = Pick<GitHubPullRequest, 'number' | 'headRefName' | 'headRefOid'>

export type PullRequestNameCheck<T extends PullRequestHead = MergedPullRequest> =
  | { pullRequest: T; containsTip: boolean }
  | { error: string }
  | null

function command(
  cwd: string,
  argv: string[],
  label: string,
  githubEnvironment: GitHubTokenEnvironment = {},
): string {
  let process: ReturnType<typeof startBoundedSync>
  try {
    // Output is parsed, so a forced-color environment must not reach gh or git.
    const { FORCE_COLOR: _force, CLICOLOR_FORCE: _clicolor, ...env } = targetGitEnvironment(cwd)
    process = startBoundedSync(argv, {
      budget: budgetForArgv(argv),
      cwd,
      env: { ...env, ...githubEnvironment, NO_COLOR: '1' },
    })
  } catch (error) {
    if (error instanceof BoundExceededError) throw error
    throw new Error(`${label} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (process.exitCode !== 0) {
    throw new Error(`${label} failed: ${process.stderr.trim() || `exit ${process.exitCode}`}`)
  }
  return process.stdout.trim()
}

function git(cwd: string, ...args: string[]): string {
  return command(cwd, ['git', ...args], `git ${args.join(' ')}`)
}

function hasPullRequestFields(row: Record<string, unknown>): boolean {
  const mergeCommit = row.mergeCommit
  return (
    Number.isInteger(row.number) &&
    typeof row.headRefName === 'string' &&
    typeof row.headRefOid === 'string' &&
    typeof row.title === 'string' &&
    (mergeCommit === null ||
      (typeof mergeCommit === 'object' &&
        mergeCommit !== null &&
        typeof (mergeCommit as Record<string, unknown>).oid === 'string'))
  )
}

function isGitHubPullRequest(value: unknown): value is GitHubPullRequest {
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return (
    hasPullRequestFields(row) &&
    (row.state === 'OPEN' || row.state === 'CLOSED' || row.state === 'MERGED') &&
    (typeof row.mergedAt === 'string' || row.mergedAt === null)
  )
}

export type PullRequestListing<T extends GitHubPullRequest = GitHubPullRequest> = {
  pullRequests: T[]
  truncated: boolean
}

/** Validate and classify one GitHub listing at its caller-selected limit. */
export function pullRequestListing(value: unknown, limit: number): PullRequestListing {
  if (!Array.isArray(value) || !value.every(isGitHubPullRequest)) {
    throw new Error('pull-request listing returned an unexpected JSON shape')
  }
  return { pullRequests: value, truncated: value.length === limit }
}

function listPullRequests(
  project: Project,
  filters: readonly string[],
  limit: number,
  state: 'merged',
  json: string,
  githubEnvironment?: GitHubTokenEnvironment,
): PullRequestListing<MergedPullRequest>
function listPullRequests(
  project: Project,
  filters: readonly string[],
  limit: number,
  state: 'all',
  json: string,
  githubEnvironment?: GitHubTokenEnvironment,
): PullRequestListing
function listPullRequests(
  project: Project,
  filters: readonly string[],
  limit: number,
  state: 'all' | 'merged',
  json: string,
  githubEnvironment: GitHubTokenEnvironment = {},
): PullRequestListing {
  const output = command(
    project.path,
    ['gh', 'pr', 'list', '--state', state, ...filters, '--limit', String(limit), '--json', json],
    'pull-request listing',
    githubEnvironment,
  )
  let value: unknown
  try {
    value = JSON.parse(output || '[]')
  } catch (error) {
    throw new Error(
      `pull-request listing returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const listing = pullRequestListing(value, limit)
  if (
    state === 'merged' &&
    listing.pullRequests.some(
      (pullRequest) => pullRequest.state !== 'MERGED' || pullRequest.mergedAt === null,
    )
  ) {
    throw new Error('pull-request listing returned a non-merged row for --state merged')
  }
  return listing as PullRequestListing<MergedPullRequest>
}

const PULL_REQUEST_JSON = 'number,state,headRefName,headRefOid,title,mergeCommit,mergedAt'

export function mergedPullRequests(
  project: Project,
  githubEnvironment: GitHubTokenEnvironment = {},
): PullRequestListing<MergedPullRequest> {
  return listPullRequests(
    project,
    [],
    GH_MERGED_PR_LIMIT,
    'merged',
    PULL_REQUEST_JSON,
    githubEnvironment,
  )
}

export function targetedMergedPullRequests(
  project: Project,
  filter: { head: string } | { search: string },
  githubEnvironment: GitHubTokenEnvironment = {},
): PullRequestListing<MergedPullRequest> {
  const filters = 'head' in filter ? ['--head', filter.head] : ['--search', filter.search]
  return listPullRequests(
    project,
    filters,
    GH_TARGETED_MERGED_PR_LIMIT,
    'merged',
    PULL_REQUEST_JSON,
    githubEnvironment,
  )
}

/** List every pull-request state for one exact head branch. */
export function targetedTaskBranchPullRequests(
  project: Project,
  branch: string,
  githubEnvironment: GitHubTokenEnvironment = {},
): PullRequestListing {
  return listPullRequests(
    project,
    ['--head', branch],
    GH_TARGETED_MERGED_PR_LIMIT,
    'all',
    PULL_REQUEST_JSON,
    githubEnvironment,
  )
}

/** Confirm a numbered pull request's merge state through gh. */
export function viewPullRequest(
  project: Project,
  reference: number | string,
  githubEnvironment: GitHubTokenEnvironment = {},
): PullRequestView {
  const output = command(
    project.path,
    [
      'gh',
      'pr',
      'view',
      String(reference),
      '--json',
      'state,mergedAt,mergeCommit,headRefName,baseRefName,url',
    ],
    `gh pr view ${reference}`,
    githubEnvironment,
  )
  let value: unknown
  try {
    value = JSON.parse(output || '{}')
  } catch (error) {
    throw new Error(
      `gh pr view ${reference} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!value || typeof value !== 'object')
    throw new Error(`gh pr view ${reference} returned an unexpected JSON shape`)
  const row = value as Record<string, unknown>
  const mergeCommit = row.mergeCommit
  if (
    typeof row.state !== 'string' ||
    typeof row.headRefName !== 'string' ||
    typeof row.baseRefName !== 'string' ||
    typeof row.url !== 'string' ||
    !(
      mergeCommit === null ||
      (typeof mergeCommit === 'object' &&
        mergeCommit !== null &&
        typeof (mergeCommit as Record<string, unknown>).oid === 'string')
    ) ||
    !(typeof row.mergedAt === 'string' || row.mergedAt === null || row.mergedAt === undefined)
  )
    throw new Error(`gh pr view ${reference} returned an unexpected JSON shape`)
  return {
    state: row.state,
    mergedAt: typeof row.mergedAt === 'string' ? row.mergedAt : null,
    mergeCommit:
      mergeCommit && typeof mergeCommit === 'object'
        ? ((mergeCommit as Record<string, unknown>).oid as string)
        : null,
    headRefName: row.headRefName,
    baseRefName: row.baseRefName,
    url: row.url,
  }
}

function fetchPullRequest(project: Project, pullRequest: PullRequestHead): string | null {
  try {
    git(
      project.path,
      'fetch',
      '--no-tags',
      '--no-write-fetch-head',
      'origin',
      pullRequest.headRefOid,
    )
    return null
  } catch (shaError) {
    if (shaError instanceof BoundExceededError) throw shaError
    try {
      git(
        project.path,
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        'origin',
        `refs/pull/${pullRequest.number}/head`,
      )
      return null
    } catch (refError) {
      if (refError instanceof BoundExceededError) throw refError
      return `PR #${pullRequest.number} fetch failed by SHA (${String(shaError)}) and pull ref (${String(refError)})`
    }
  }
}

function fetchPullRequestCached(
  project: Project,
  pullRequest: PullRequestHead,
  fetched: Map<number, string | null>,
): string | null {
  let failure = fetched.get(pullRequest.number)
  if (failure === undefined) {
    failure = fetchPullRequest(project, pullRequest)
    fetched.set(pullRequest.number, failure)
  }
  return failure
}

export function pullRequestCommitCheck(
  project: Project,
  pullRequests: readonly MergedPullRequest[],
  branchTip: string,
  fetched: Map<number, string | null>,
): PullRequestCommitCheck {
  let failure: string | null = null
  for (const pullRequest of pullRequests) {
    const fetchFailure = fetchPullRequestCached(project, pullRequest, fetched)
    if (fetchFailure) {
      failure ??= fetchFailure
      continue
    }
    try {
      const cherry = git(project.path, 'cherry', pullRequest.headRefOid, branchTip)
      if (!cherry.split('\n').some((line) => line.startsWith('+'))) {
        return { number: pullRequest.number }
      }
    } catch (error) {
      if (error instanceof BoundExceededError) throw error
      failure ??= `PR #${pullRequest.number} commit check failed: ${String(error)}`
    }
  }
  return failure ? { error: failure } : null
}

export function pullRequestNameCheck<T extends PullRequestHead>(
  project: Project,
  pullRequests: readonly T[],
  branch: string,
  branchTip: string,
  fetched: Map<number, string | null>,
): PullRequestNameCheck<T> {
  let failure: string | null = null
  let mismatch: T | null = null
  for (const pullRequest of pullRequests.filter((candidate) => candidate.headRefName === branch)) {
    const fetchFailure = fetchPullRequestCached(project, pullRequest, fetched)
    if (fetchFailure) {
      failure ??= fetchFailure
      continue
    }
    try {
      const mergeBase = forkPoint(project.path, branchTip, pullRequest.headRefOid)
      if (mergeBase.kind === 'cannot-tell') {
        failure ??= `PR #${pullRequest.number} head containment check failed: ${mergeBase.reason}; establish it with ${mergeBase.establishingCommand}`
        continue
      }
      if (mergeBase.kind === 'unrelated') {
        failure ??= `PR #${pullRequest.number} head containment check failed: git merge-base ${branchTip} ${pullRequest.headRefOid} found no common ancestor`
        continue
      }
      if (mergeBase.kind === 'found' && mergeBase.commit === branchTip)
        return { pullRequest, containsTip: true }
      mismatch = pullRequest
    } catch (error) {
      if (error instanceof BoundExceededError) throw error
      failure ??= `PR #${pullRequest.number} head containment check failed: ${String(error)}`
    }
  }
  if (failure) return { error: failure }
  return mismatch ? { pullRequest: mismatch, containsTip: false } : null
}
