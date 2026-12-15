import type { AncestryAnswer, CannotTell, ForkPointAnswer } from './lineage-answer.ts'

type LineageGitResult = { exitCode: number; output: string }
export type LineageGitRunner = (cwd: string, args: readonly string[]) => LineageGitResult

export function cannotTell(
  evidence: string,
  target: string,
  args: readonly string[],
  result: LineageGitResult,
): CannotTell {
  const command = `git ${args.join(' ')}`
  return {
    kind: 'cannot-tell',
    reason: `${command} failed for evidence ${evidence} and target ${target}: ${result.output || `exit ${result.exitCode}`}`,
    establishingCommand: 'git fetch --all --prune',
  }
}

/** Ask one ancestry question. Exit one is a known "no"; every other failure is unknown. */
export function isAncestor(
  cwd: string,
  ancestor: string,
  descendant: string,
  runner: LineageGitRunner,
): AncestryAnswer {
  const args = ['merge-base', '--is-ancestor', ancestor, descendant]
  const result = runner(cwd, args)
  if (result.exitCode === 0) return { kind: 'yes' }
  if (result.exitCode === 1) return { kind: 'no' }
  return cannotTell(ancestor, descendant, args, result)
}

/** Ask one ancestry question while preserving direct Git's throwing failure contract. */
export function isAncestorOrThrow(
  cwd: string,
  ancestor: string,
  descendant: string,
  runner: LineageGitRunner,
): boolean {
  const answer = isAncestor(cwd, ancestor, descendant, runner)
  if (answer.kind === 'cannot-tell') {
    throw new Error(`${answer.reason}; establish it with ${answer.establishingCommand}`)
  }
  return answer.kind === 'yes'
}

/** Read one fork point without collapsing a missing object or failed command into an empty value. */
export function forkPoint(
  cwd: string,
  left: string,
  right: string,
  runner: LineageGitRunner,
): ForkPointAnswer {
  const args = ['merge-base', left, right]
  const result = runner(cwd, args)
  if (result.exitCode === 0 && result.output) return { kind: 'found', commit: result.output }
  if (result.exitCode === 1) return { kind: 'unrelated' }
  return cannotTell(left, right, args, result)
}

/** Read one fork point with the throwing contract of a direct Git invocation. */
export function forkPointOrThrow(
  cwd: string,
  left: string,
  right: string,
  runner: LineageGitRunner,
): string {
  const answer = forkPoint(cwd, left, right, runner)
  if (answer.kind === 'found') return answer.commit
  if (answer.kind === 'unrelated') {
    throw new Error(`git merge-base ${left} ${right} found no common ancestor`)
  }
  throw new Error(`${answer.reason}; establish it with ${answer.establishingCommand}`)
}
