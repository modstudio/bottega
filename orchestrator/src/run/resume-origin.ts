// concern: resume origin
/** Reads one origin branch within a shared deadline and supplies Git facts for tree recovery. */

import { startBounded } from '../../../shared/bounded-process.ts'
import { git, gitContext, targetGitEnvironment } from '../git/git-environment.ts'
import { isAncestorOrThrow } from '../lineage/lineage-git.ts'
import {
  type PushedTip,
  type ResumeTreeFacts,
  resumeTipCandidate,
  type TipRelation,
} from './resume-tree.ts'

export async function readPushedTip(repoRoot: string, branch: string): Promise<PushedTip> {
  if (!git(['remote'], repoRoot).split('\n').includes('origin'))
    return { source: 'absent', tip: null }
  const head = `refs/heads/${branch}`
  const tracking = `refs/remotes/origin/${branch}`
  const lastFetched = () => gitContext(repoRoot, 'rev-parse', '--verify', `${tracking}^{commit}`)
  const options = {
    budget: 'git-network' as const,
    cwd: repoRoot,
    signal: AbortSignal.timeout(15_000),
  }
  try {
    const listed = await startBounded(
      ['git', 'ls-remote', '--exit-code', '--heads', 'origin', head],
      { ...options, env: targetGitEnvironment(repoRoot) },
    )
    if (listed.exitCode === 2) return { source: 'absent', tip: null }
    if (listed.exitCode === 0) {
      const advertised = listed.stdout
        .split('\n')
        .map((line) => line.split('\t'))
        .find(([, ref]) => ref === head)?.[0]
      if (!advertised) return { source: 'absent', tip: null }
      if (advertised === lastFetched()) return { source: 'fresh', tip: advertised }
      const fetched = await startBounded(
        ['git', 'fetch', '--no-tags', '--no-recurse-submodules', 'origin', `+${head}:${tracking}`],
        { ...options, env: targetGitEnvironment(repoRoot) },
      )
      const tip = fetched.exitCode === 0 ? lastFetched() : null
      if (tip) return { source: 'fresh', tip }
    }
  } catch {
    // Both remote calls share the deadline. A failed lookup or fetch uses the tracking ref.
  }
  return { source: 'last-fetched', tip: lastFetched() }
}

function pushedTipRelation(repoRoot: string, candidate: string, pushed: string): TipRelation {
  if (candidate === pushed) return 'same'
  if (isAncestorOrThrow(repoRoot, candidate, pushed)) return 'pushed-ahead'
  if (isAncestorOrThrow(repoRoot, pushed, candidate)) return 'candidate-ahead'
  return 'diverged'
}

export function resumeOriginFacts(
  repoRoot: string,
  tips: Pick<ResumeTreeFacts, 'branchTip' | 'retainedTip' | 'recordedTip'>,
  pushed: PushedTip,
): Pick<
  ResumeTreeFacts,
  'pushed' | 'pushedRelation' | 'candidateCommitterDate' | 'pushedCommitterDate'
> {
  const noDates = { candidateCommitterDate: null, pushedCommitterDate: null }
  if (!pushed.tip) return { pushed, pushedRelation: null, ...noDates }
  const candidate = resumeTipCandidate(tips).tip
  const resolved =
    candidate && gitContext(repoRoot, 'rev-parse', '--verify', `${candidate}^{commit}`)
  if (!resolved) return { pushed, pushedRelation: null, ...noDates }
  const pushedRelation = pushedTipRelation(repoRoot, resolved, pushed.tip)
  const date = (tip: string) => Number(git(['show', '-s', '--format=%ct', tip], repoRoot))
  const dates =
    !tips.branchTip && pushedRelation === 'diverged'
      ? { candidateCommitterDate: date(resolved), pushedCommitterDate: date(pushed.tip) }
      : noDates
  return { pushed, pushedRelation, ...dates }
}
