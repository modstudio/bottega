// concern: review-coverage
import type { Database } from 'bun:sqlite'
import { startBoundedSyncBytes } from '../../../shared/bounded-process.ts'
import { nulPathListArgs, splitNulPaths } from '../../../shared/git-path-list.ts'
import { db } from '../database/db.ts'
import { forkPoint } from '../lineage/lineage-git.ts'
import { changeIdentity } from './change-identity.ts'
import { git, reviewGit, targetGitEnvironment } from './review-pins.ts'
import { reviewRemoteTrunkRefExists, reviewTrunkRef } from './review-target.ts'
import type {
  CoverageGitResult,
  CoverageGitRunner,
  CoverageVerdict,
  ReviewCoverageInput,
  ReviewListRow,
} from './review-types.ts'
import { gatherSameChange } from './same-change-git.ts'

function coverageGit(repoRoot: string): CoverageGitRunner {
  return (args, stdin, stdinFile) => {
    const p = startBoundedSyncBytes(['git', ...args], {
      budget: 'git-plumbing',
      cwd: repoRoot,
      env: targetGitEnvironment(repoRoot),
      stdin,
      stdinFile,
    })
    return {
      ok: p.exitCode === 0,
      out: new TextDecoder().decode(p.stdout).trim(),
      stdout: p.stdout,
      err: p.stderr.trim() || `exit ${p.exitCode}`,
      exitCode: p.exitCode ?? -1,
    }
  }
}

function coverageOutput(result: CoverageGitResult, args: string[]): string {
  if (!result.ok) throw new Error(`git ${args.join(' ')} failed: ${result.err}`)
  return result.out
}

function commitsFrom(runner: CoverageGitRunner, args: string[]): string[] {
  const result = runner(args)
  return result.ok && result.out ? result.out.split('\n') : []
}

function coverageForkPoint(runner: CoverageGitRunner, left: string, right: string) {
  const result = runner(['merge-base', left, right])
  return {
    answer: forkPoint('', left, right, () => ({
      exitCode: result.exitCode ?? (result.ok ? 0 : -1),
      output: result.ok ? result.out : result.err,
    })),
    result,
  }
}

function commitForTree(
  runner: CoverageGitRunner,
  review: ReviewCoverageInput,
  tree: string,
): { commit: string | null; resolution: 'pin' | 'walk' } {
  const pinned = review.lenses.filter((lens) => lens.headCommit !== null)
  if (pinned.length) {
    const commits = new Set(pinned.map((lens) => lens.headCommit!))
    if (commits.size === 1) {
      const commit = pinned[0]!.headCommit!
      if (runner(['cat-file', '-e', `${commit}^{commit}`]).ok) {
        const args = ['rev-parse', `${commit}^{tree}`]
        if (coverageOutput(runner(args), args) === tree) {
          return { commit, resolution: 'pin' }
        }
      }
    }
    if (pinned.length === review.lenses.length) {
      return { commit: null, resolution: 'pin' }
    }
  }
  const branches = [
    ...new Set(
      review.lenses
        .filter((lens) => lens.inputTree === tree)
        .map((lens) => lens.branch)
        .filter((branch): branch is string => Boolean(branch)),
    ),
  ]
  const seen = new Set<string>()
  const candidates = branches.flatMap((branch) =>
    commitsFrom(runner, ['rev-list', '--walk-reflogs', '--max-count=50', branch]),
  )
  for (const commit of candidates) {
    seen.add(commit)
    const args = ['rev-parse', `${commit}^{tree}`]
    if (coverageOutput(runner(args), args) === tree) return { commit, resolution: 'walk' }
  }
  for (const commit of commitsFrom(runner, ['log', '--all', '--format=%H', '--max-count=500'])) {
    if (seen.has(commit)) continue
    const args = ['rev-parse', `${commit}^{tree}`]
    if (coverageOutput(runner(args), args) === tree) return { commit, resolution: 'walk' }
  }
  return { commit: null, resolution: 'walk' }
}

function changedPaths(runner: CoverageGitRunner, from: string, to: string): Set<string> {
  const args = nulPathListArgs(['diff', '--name-only', `${from}..${to}`])
  const output = coverageOutput(runner(args), args)
  return new Set(splitNulPaths(output))
}

function compareCoverageChange(input: {
  runner: CoverageGitRunner
  review: ReviewCoverageInput
  oldBase: string
  reviewedCommit: string
  newBase: string
  tip: string
  tipTree: string
}) {
  const candidatePaths = [...changedPaths(input.runner, input.newBase, input.tip)].sort()
  const reviewedPaths = input.review.pathSet
    ? (JSON.parse(input.review.pathSet) as string[])
    : [...changedPaths(input.runner, input.oldBase, input.reviewedCommit)].sort()
  const messageResult = input.runner(['log', '--format=%B', `${input.newBase}..${input.tip}`])
  const message = messageResult.ok ? messageResult.out : ''
  return gatherSameChange({
    runner: input.runner,
    reviewed: {
      patchId:
        input.review.patchId ?? changeIdentity(input.runner, input.oldBase, input.reviewedCommit),
      zeroContextPatchId: input.review.zeroContextPatchId,
      paths: reviewedPaths,
      message: input.review.commitMessage ?? null,
    },
    reviewedCommit: input.reviewedCommit,
    oldBase: input.oldBase,
    current: { paths: candidatePaths, message },
    tip: input.tip,
    tipTree: input.tipTree,
    newBase: input.newBase,
  })
}

const invalidCoverage = (reason: string, resolution: 'pin' | 'walk'): CoverageVerdict => ({
  kind: 'invalid',
  reason,
  resolution,
})

export function reviewCoverageVerdict(
  repoRoot: string,
  review: ReviewCoverageInput,
  tip: string,
  trunk: string,
  runner: CoverageGitRunner = coverageGit(repoRoot),
  opts?: { skipExact?: boolean },
): CoverageVerdict {
  const treeArgs = ['rev-parse', `${tip}^{tree}`]
  const treeResult = runner(treeArgs)
  if (!treeResult.ok)
    return { kind: 'invalid', reason: `git ${treeArgs.join(' ')} failed: ${treeResult.err}` }
  const tree = treeResult.out
  if (
    !opts?.skipExact &&
    review.lenses.length > 0 &&
    review.lenses.every((lens) => lens.tree === tree) &&
    review.lenses.every(
      (lens) =>
        lens.headCommit !== null && runner(['cat-file', '-e', `${lens.headCommit}^{commit}`]).ok,
    )
  ) {
    return { kind: 'exact' }
  }
  const reviewedTree = review.lenses[0]?.tree
  if (!reviewedTree || !review.lenses.every((lens) => lens.tree === reviewedTree)) {
    return { kind: 'invalid', reason: 'review lenses do not agree on one tree' }
  }
  if (
    !review.lenses.every(
      (lens) => lens.inputTree === reviewedTree && lens.branch !== null && lens.baseCommit !== null,
    )
  ) {
    return { kind: 'invalid', reason: 'lens metadata incomplete' }
  }
  const bases = new Set(review.lenses.map((lens) => lens.baseCommit))
  if (bases.size !== 1) return { kind: 'invalid', reason: 'lens bases disagree' }
  const resolved = commitForTree(runner, review, reviewedTree)
  const reviewedCommit = resolved.commit
  if (!reviewedCommit) return invalidCoverage('reviewed commit not found', resolved.resolution)
  const baseCommit = review.lenses[0]!.baseCommit!
  if (!runner(['cat-file', '-e', `${baseCommit}^{commit}`]).ok) {
    return invalidCoverage('reviewed commit not found', resolved.resolution)
  }
  const oldBase = coverageForkPoint(runner, reviewedCommit, baseCommit)
  const oldBaseResult = oldBase.answer
  if (oldBaseResult.kind === 'unrelated') {
    return invalidCoverage(
      `git merge-base ${reviewedCommit} ${baseCommit} failed: no common ancestor`,
      resolved.resolution,
    )
  }
  if (oldBaseResult.kind === 'cannot-tell') {
    return invalidCoverage(
      `git merge-base ${reviewedCommit} ${baseCommit} failed: ${oldBase.result.err}; establish it with ${oldBaseResult.establishingCommand}`,
      resolved.resolution,
    )
  }
  const oldBaseCommit = oldBaseResult.commit
  const remoteTrackingRefExists = reviewRemoteTrunkRefExists(trunk, (args) => runner(args).ok)
  const newTrunk = reviewTrunkRef(remoteTrackingRefExists, trunk)
  const newBase = coverageForkPoint(runner, tip, newTrunk)
  const newBaseResult = newBase.answer
  if (newBaseResult.kind === 'unrelated') {
    return invalidCoverage(
      `git merge-base ${tip} ${trunk} failed: no common ancestor`,
      resolved.resolution,
    )
  }
  if (newBaseResult.kind === 'cannot-tell') {
    return invalidCoverage(
      `git merge-base ${tip} ${trunk} failed: ${newBase.result.err}; establish it with ${newBaseResult.establishingCommand}`,
      resolved.resolution,
    )
  }
  const newBaseCommit = newBaseResult.commit
  const comparison = compareCoverageChange({
    runner,
    review,
    reviewedCommit,
    oldBase: oldBaseCommit,
    tip,
    tipTree: tree,
    newBase: newBaseCommit,
  })
  if (!comparison.decision.same) {
    return invalidCoverage(comparison.decision.reason ?? 'change differs', resolved.resolution)
  }
  return {
    kind: 'carried',
    class:
      review.commitMessage !== null &&
      review.commitMessage !== undefined &&
      comparison.decision.messageChanged
        ? 'no-code-change'
        : 'trivial-rebase',
    resolution: resolved.resolution,
    tip,
    tree,
    reviewRecordId: review.recordId,
    reviewedCommit,
    reviewedTree,
    patchId: comparison.current.patchId,
    zeroContextPatchId: comparison.current.zeroContextPatchId,
    oldBase,
    newBase,
  }
}

export function projectRecord(
  database: Database,
  name: string,
): { path: string; trunk: string } | null {
  const row = database.query('SELECT path, settings FROM project WHERE name=?').get(name) as {
    path: string
    settings: string
  } | null
  if (!row) return null
  let settings: Record<string, unknown> = {}
  try {
    settings = JSON.parse(row.settings)
  } catch {
    return null
  }
  return { path: row.path, trunk: typeof settings.trunk === 'string' ? settings.trunk.trim() : '' }
}

export function currentCoverage(
  review: ReviewCoverageInput,
  project: string | null,
  database: Database,
  knownBranches?: ReadonlySet<string>,
  commandCache?: Map<string, CoverageGitResult>,
): ReviewListRow['coverage'] {
  if (!project) return null
  const registered = projectRecord(database, project)
  if (!registered?.trunk) return null
  const branches = [
    ...new Set(review.lenses.map((lens) => lens.branch).filter((x): x is string => Boolean(x))),
  ]
  if (!branches.length) return null
  if (knownBranches && branches.some((branch) => !knownBranches.has(branch))) return null
  const baseRunner = reviewGit(registered.path)
  const runner: CoverageGitRunner = commandCache
    ? (args, stdin, stdinFile) => {
        if (stdinFile || args.some((arg) => arg.startsWith('--output='))) {
          return baseRunner(args, stdin, stdinFile)
        }
        const key = `${JSON.stringify(args)}\0${stdin ? Buffer.from(stdin).toString('base64') : ''}`
        const cached = commandCache.get(key)
        if (cached) return cached
        const result = baseRunner(args, stdin)
        commandCache.set(key, result)
        return result
      }
    : baseRunner
  const verdicts = branches.flatMap((branch) => {
    const ref = `refs/heads/${branch}`
    const tip = runner(['rev-parse', '--verify', ref])
    if (!tip.ok) return [null]
    const verdict = reviewCoverageVerdict(
      registered.path,
      review,
      tip.out,
      registered.trunk,
      runner,
    )
    return [
      verdict.kind === 'invalid'
        ? ('stale' as const)
        : verdict.kind === 'carried'
          ? verdict.class
          : verdict.kind,
    ]
  })
  if (verdicts.includes(null)) return null
  if (verdicts.includes('stale')) return 'stale'
  return verdicts.includes('no-code-change')
    ? 'no-code-change'
    : verdicts.includes('trivial-rebase')
      ? 'trivial-rebase'
      : 'exact'
}

/** Read local branch names once for callers evaluating many historical reviews. */
export function reviewBranchNames(project: string, database: Database): Set<string> | null {
  const registered = projectRecord(database, project)
  if (!registered) return null
  const result = git(registered.path, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
  return result.ok ? new Set(result.out.split('\n').filter(Boolean)) : null
}

export type CoverageAudit = {
  count: number
  review_record_ids: string[]
  partial_review_record_ids: string[]
}

/** Find completed reviews whose lenses measured trunk at their own worktree cut. */
export function coverageAudit(database: Database = db()): CoverageAudit {
  const projects = database.query('SELECT name, path, settings FROM project').all() as {
    name: string
    path: string
    settings: string | null
  }[]
  const registered = new Map<string, { path: string; trunk: string | null }>()
  for (const project of projects) {
    let trunk: string | null = null
    try {
      const settings = JSON.parse(project.settings ?? '{}') as { trunk?: unknown }
      if (typeof settings.trunk === 'string' && settings.trunk.trim()) trunk = settings.trunk
    } catch {
      /* an unreadable project setting cannot identify trunk */
    }
    registered.set(project.name, { path: project.path, trunk })
  }
  const rows = database
    .query(
      `SELECT review.record_id AS review_record_id, run.repo, run.started_at, run.base_commit, review_lens.reviewed_tree
       FROM review
       JOIN review_lens ON review_lens.review_record_id=review.record_id
       JOIN run ON run.record_id=review_lens.run_record_id
      WHERE review.completed_at IS NOT NULL AND run.review_ref IS NULL
      ORDER BY review.number, review_lens.record_id`,
    )
    .all() as {
    review_record_id: string
    repo: string | null
    started_at: string
    base_commit: string | null
    reviewed_tree: string | null
  }[]
  const fallbackTrees = new Map<string, Set<string>>()
  const matches = new Map<string, boolean[]>()
  for (const row of rows) {
    const project = row.repo ? registered.get(row.repo) : null
    let expected: Set<string> | null = null
    if (project && row.base_commit) {
      const tree = git(project.path, ['rev-parse', '--verify', `${row.base_commit}^{tree}`])
      if (tree.ok) expected = new Set([tree.out])
    } else if (project?.trunk) {
      const cacheKey = `${row.repo}\0${row.started_at}`
      expected = fallbackTrees.get(cacheKey) ?? null
      if (!expected) {
        const history = git(project.path, [
          'log',
          '-n',
          '2000',
          '--format=%T',
          `--before=${row.started_at}`,
          project.trunk,
        ])
        expected = new Set(history.ok ? history.out.split('\n').filter(Boolean) : [])
        fallbackTrees.set(cacheKey, expected)
      }
    }
    const lensMatches = matches.get(row.review_record_id) ?? []
    lensMatches.push(Boolean(row.reviewed_tree && expected?.has(row.reviewed_tree)))
    matches.set(row.review_record_id, lensMatches)
  }
  const reviewIds: string[] = []
  const partialReviewIds: string[] = []
  for (const [reviewId, lensMatches] of matches) {
    if (lensMatches.length && lensMatches.every(Boolean)) reviewIds.push(reviewId)
    else if (lensMatches.some(Boolean)) partialReviewIds.push(reviewId)
  }
  return {
    count: reviewIds.length,
    review_record_ids: reviewIds,
    partial_review_record_ids: partialReviewIds,
  }
}
