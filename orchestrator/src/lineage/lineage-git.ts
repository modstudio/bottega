// concern: lineage git adapter
/** Gathers commit relations without collapsing missing objects or failed git commands into "no". */

import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { targetGitEnvironment } from '../git/git-environment.ts'
import type { LineageRelation } from './lineage-decision.ts'

type LineageGitResult = { exitCode: number; output: string }
export type LineageGitRunner = (cwd: string, args: readonly string[]) => LineageGitResult

const runGit: LineageGitRunner = (cwd, args) => {
  const result = startBoundedSync(['git', ...args], {
    budget: 'git-plumbing',
    cwd,
    env: targetGitEnvironment(cwd),
  })
  return {
    exitCode: result.exitCode ?? -1,
    output: [result.stdout.toString(), result.stderr.toString()].filter(Boolean).join('').trim(),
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

function cannotTell(
  evidence: string,
  target: string,
  args: readonly string[],
  result: LineageGitResult,
): LineageRelation {
  const command = `git ${args.join(' ')}`
  return {
    kind: 'cannot-tell',
    reason: `${command} failed for evidence ${evidence} and target ${target}: ${result.output || `exit ${result.exitCode}`}`,
    establishingCommand: 'git fetch --all --prune',
  }
}

/** Read the repository relation. Exit 1 means "not ancestor"; every other failure is unknown. */
export function inspectGitLineage(
  cwd: string,
  evidence: string,
  target: string,
  runner: LineageGitRunner = runGit,
): LineageRelation {
  if (evidence === target) return { kind: 'same' }
  const evidenceToTarget = ['merge-base', '--is-ancestor', evidence, target]
  const evidenceResult = runner(cwd, evidenceToTarget)
  if (evidenceResult.exitCode === 0) return { kind: 'target-descends' }
  if (evidenceResult.exitCode !== 1)
    return cannotTell(evidence, target, evidenceToTarget, evidenceResult)

  const targetToEvidence = ['merge-base', '--is-ancestor', target, evidence]
  const targetResult = runner(cwd, targetToEvidence)
  if (targetResult.exitCode === 0) return { kind: 'evidence-descends' }
  if (targetResult.exitCode !== 1)
    return cannotTell(evidence, target, targetToEvidence, targetResult)

  const tree = ['diff', '--quiet', evidence, target, '--']
  const treeResult = runner(cwd, tree)
  if (treeResult.exitCode === 0) return { kind: 'same-tree' }
  if (treeResult.exitCode === 1) return { kind: 'diverged' }
  return cannotTell(evidence, target, tree, treeResult)
}
