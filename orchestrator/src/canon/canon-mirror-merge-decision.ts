// concern: canon mirror merge
/** Applies mirror identity, autonomy and required-check proof before requesting a forge action. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { Project } from '../project/projects.ts'
import { decideMergeProof, type MergeProofDecision } from '../pull-request/merge-decision.ts'
import type { CanonExactCopy } from './canon-exact-copy.ts'
import type { CanonMirrorPort, CanonMirrorPullRequest } from './canon-mirror-port.ts'

type MergeMethod = NonNullable<Project['settings']['release']>['mergeMethod']
type Decision = { action: 'merge' | 'queue' | 'check' } | { action: 'hold'; reason: string }

export function canonMirrorMergeArgs(
  number: number,
  commit: string,
  method: MergeMethod,
): string[] {
  return ['gh', 'pr', 'merge', String(number), `--${method}`, '--match-head-commit', commit]
}

export function decideCanonMirrorMerge(input: {
  shipLevel: string
  headMatches: boolean
  copy: CanonExactCopy
  requiredChecks: readonly string[]
  mergeQueue: boolean
  proof: MergeProofDecision | null
}): Decision {
  if (input.shipLevel !== 'auto')
    return { action: 'hold', reason: `ship autonomy is ${input.shipLevel}` }
  if (!input.headMatches)
    return {
      action: 'hold',
      reason: 'pull request does not match the canon publication head and branches',
    }
  if (!input.copy.exact)
    return {
      action: 'hold',
      reason: `not an exact canon copy: ${input.copy.reason}; retry the canon mirror`,
    }
  if (!input.requiredChecks.length)
    return {
      action: 'hold',
      reason: `no required checks declared; set release.requiredChecks with ${PLATFORM_SLUG} project set`,
    }
  if (input.mergeQueue) return { action: 'queue' }
  if (!input.proof) return { action: 'check' }
  if (!input.proof.admitted) return { action: 'hold', reason: input.proof.refusal }
  return { action: 'merge' }
}

export function landCanonMirrorPullRequest(input: {
  cwd: string
  pr: CanonMirrorPullRequest
  commit: string
  port: CanonMirrorPort
  shipLevel: string
  headMatches: boolean
  release: Project['settings']['release']
  exactCopy: () => CanonExactCopy
}): string {
  const { cwd, pr, commit, port, shipLevel, headMatches, release } = input
  const copy =
    shipLevel === 'auto' && headMatches
      ? input.exactCopy()
      : { exact: false as const, reason: 'publication is ineligible' }
  const requiredChecks = release?.requiredChecks ?? []
  const mergeQueue = release?.mergeQueue ?? false
  const facts = { shipLevel, headMatches, copy, requiredChecks, mergeQueue }
  const initial = decideCanonMirrorMerge({ ...facts, proof: null })
  if (initial.action === 'queue') {
    port.enqueue(cwd, pr.number, commit)
    return 'queued'
  }
  if (initial.action === 'hold') return `left open, ${initial.reason}`
  if (!release) throw new Error('no release settings for canon merge')

  let checks: ReturnType<CanonMirrorPort['readChecks']>
  try {
    checks = port.readChecks(cwd, pr.number)
  } catch {
    return 'left open, required checks could not be read; retry the canon mirror'
  }
  const proof = decideMergeProof({
    kind: 'required-checks',
    number: pr.number,
    headCommit: commit,
    currentHeadCommit: pr.headSha,
    requiredChecks,
    checks,
  })
  const decision = decideCanonMirrorMerge({ ...facts, proof })
  if (decision.action === 'hold') return `left open, ${decision.reason}`
  port.merge(cwd, pr.number, commit, release.mergeMethod)
  return 'merged'
}
