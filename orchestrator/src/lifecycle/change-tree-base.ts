// concern: lifecycle change tree base
/** Chooses and refreshes the remote landing base before tree creation. */

import { startBounded } from '../../../shared/bounded-process.ts'
import { targetGitEnvironment } from '../git/git-environment.ts'

export type ChangeTreeBaseDecision =
  | { kind: 'explicit'; base: string }
  | { kind: 'remote-landing'; base: string; remote: string; landing: string }
  | { kind: 'caller-head' }

export function changeTreeBaseDecision(input: {
  explicitBase?: string
  callerIsRegisteredMain: boolean
  landingBranch: string
}): ChangeTreeBaseDecision {
  if (input.explicitBase) return { kind: 'explicit', base: input.explicitBase }
  if (input.callerIsRegisteredMain)
    return {
      kind: 'remote-landing',
      base: `origin/${input.landingBranch}`,
      remote: 'origin',
      landing: input.landingBranch,
    }
  return { kind: 'caller-head' }
}

export async function resolveChangeTreeBase(input: {
  repoRoot: string
  decision: ChangeTreeBaseDecision
  resolve(ref: string): string
}): Promise<{ base: string; refreshFailure?: string }> {
  if (input.decision.kind === 'explicit') return { base: input.resolve(input.decision.base) }
  if (input.decision.kind === 'caller-head') return { base: input.resolve('HEAD') }
  let refreshFailure: string | undefined
  try {
    const signal = AbortSignal.timeout(15_000)
    const result = await startBounded(
      ['git', 'fetch', input.decision.remote, input.decision.landing],
      {
        budget: 'git-network',
        cwd: input.repoRoot,
        env: targetGitEnvironment(input.repoRoot),
        signal,
      },
    )
    if (result.exitCode !== 0)
      refreshFailure = result.stderr.trim() || `git fetch exited ${result.exitCode}`
  } catch (error) {
    refreshFailure = String((error as Error)?.message ?? error)
  }
  return { base: input.resolve(input.decision.base), ...(refreshFailure ? { refreshFailure } : {}) }
}
