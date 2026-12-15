// concern: lineage git adapter
/** Public primitive entry for gathering commit relations without collapsing failed Git into "no". */

import { startBoundedSync } from '../../../shared/bounded-process.ts'
import type { AncestryAnswer, CannotTell, ForkPointAnswer } from '../../../shared/lineage-answer.ts'
import {
  cannotTell,
  type LineageGitRunner,
  forkPoint as sharedForkPoint,
  forkPointOrThrow as sharedForkPointOrThrow,
  isAncestor as sharedIsAncestor,
  isAncestorOrThrow as sharedIsAncestorOrThrow,
} from '../../../shared/lineage-git.ts'
import { targetGitEnvironment } from '../git/git-environment.ts'
import type { LineageRelation, TrunkForkPoint, TrunkResolution } from './lineage-decision.ts'
import { decideTrunkForkPoint } from './lineage-decision.ts'

export type { LineageGitRunner } from '../../../shared/lineage-git.ts'

const runGit: LineageGitRunner = (cwd, args) => {
  const result = startBoundedSync(['git', ...args], {
    budget: 'git-plumbing',
    cwd,
    env: targetGitEnvironment(cwd),
  })
  const stdout = result.stdout.toString().trim()
  const stderr = result.stderr.toString().trim()
  return {
    exitCode: result.exitCode ?? -1,
    output: result.exitCode === 0 ? stdout : [stdout, stderr].filter(Boolean).join('\n'),
  }
}

/** Compare complete commit trees. Git's ordinary diff exit codes are facts; failures are unknown. */
export function gitTreesDiffer(
  cwd: string,
  left: string,
  right: string,
  runner: LineageGitRunner = runGit,
): boolean | undefined {
  const result = runner(cwd, ['diff', '--quiet', left, right, '--'])
  if (result.exitCode === 0) return false
  if (result.exitCode === 1) return true
  return undefined
}

function cannotResolve(
  ref: string,
  args: readonly string[],
  result: ReturnType<LineageGitRunner>,
): CannotTell {
  return {
    kind: 'cannot-tell',
    reason: `git ${args.join(' ')} could not resolve ${ref}: ${result.output || `exit ${result.exitCode}`}`,
    establishingCommand: 'git fetch --all --prune',
  }
}

/** Ask one ancestry question. Exit one is a known "no"; every other failure is unknown. */
export function isAncestor(
  cwd: string,
  ancestor: string,
  descendant: string,
  runner: LineageGitRunner = runGit,
): AncestryAnswer {
  return sharedIsAncestor(cwd, ancestor, descendant, runner)
}

/** Ask one ancestry question while preserving direct Git's throwing failure contract. */
export function isAncestorOrThrow(
  cwd: string,
  ancestor: string,
  descendant: string,
  runner: LineageGitRunner = runGit,
): boolean {
  return sharedIsAncestorOrThrow(cwd, ancestor, descendant, runner)
}

/** Read one fork point without collapsing a missing object or failed command into an empty value. */
export function forkPoint(
  cwd: string,
  left: string,
  right: string,
  runner: LineageGitRunner = runGit,
): ForkPointAnswer {
  return sharedForkPoint(cwd, left, right, runner)
}

/** Read one fork point with the throwing contract of a direct Git invocation. */
export function forkPointOrThrow(
  cwd: string,
  left: string,
  right: string,
  runner: LineageGitRunner = runGit,
): string {
  return sharedForkPointOrThrow(cwd, left, right, runner)
}

/** Resolve the shared run/worktree diff floor while preserving unregistered scratch repositories. */
export function trunkForkPoint(
  cwd: string,
  tip: string,
  trunk: string,
  recordedBase: string,
  trunkConfigured: boolean,
  runner: LineageGitRunner = runGit,
): TrunkForkPoint {
  const resolveArgs = ['rev-parse', '--verify', '--quiet', `${trunk}^{commit}`]
  const resolved = runner(cwd, resolveArgs)
  const trunkAnswer: TrunkResolution =
    resolved.exitCode === 0
      ? { kind: 'resolved', forkPoint: forkPoint(cwd, tip, trunk, runner) }
      : resolved.exitCode === 1
        ? { kind: 'absent' }
        : cannotResolve(trunk, resolveArgs, resolved)
  const decision = decideTrunkForkPoint({
    trunk: trunkAnswer,
    trunkConfigured,
    trunkName: trunk,
    recordedBase,
  })
  if (decision.kind === 'refusal') throw new Error(decision.message)
  return decision.value
}

/** Read the repository relation. Exit 1 means "not ancestor"; every other failure is unknown. */
export function inspectGitLineage(
  cwd: string,
  evidence: string,
  target: string,
  runner: LineageGitRunner = runGit,
): LineageRelation {
  if (evidence === target) return { kind: 'same' }
  const evidenceResult = isAncestor(cwd, evidence, target, runner)
  if (evidenceResult.kind === 'yes') return { kind: 'target-descends' }
  if (evidenceResult.kind === 'cannot-tell') return evidenceResult

  const targetResult = isAncestor(cwd, target, evidence, runner)
  if (targetResult.kind === 'yes') return { kind: 'evidence-descends' }
  if (targetResult.kind === 'cannot-tell') return targetResult

  const tree = ['diff', '--quiet', evidence, target, '--']
  const treeResult = runner(cwd, tree)
  if (treeResult.exitCode === 0) return { kind: 'same-tree' }
  if (treeResult.exitCode === 1) return { kind: 'diverged' }
  return cannotTell(evidence, target, tree, treeResult)
}
