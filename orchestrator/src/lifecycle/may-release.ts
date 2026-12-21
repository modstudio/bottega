// concern: lifecycle may-release decision
/** The only policy that decides whether a recorded change tree may be released. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import { holderRemedy, type RunTreeHolderFact } from './run-tree-holder.ts'
import { parseChangeTreeLockReason } from './tree-identity.ts'

export type ReleaseClaim = {
  holderKind: 'attempt' | 'session' | 'process'
  holderId: string
}

export type ReleaseObservation = {
  present: boolean
  lockReason: string | null
  dirty: readonly string[]
  landed: boolean
  unpushed: number
}

export type MayReleaseDecision =
  | { kind: 'release' }
  | { kind: 'archive-then-release' }
  | {
      kind: 'keep'
      cause:
        | 'wanted'
        | 'other-machine'
        | 'fenced'
        | 'live-claim'
        | 'unique-work'
        | 'leased'
        | 'live-run'
        | 'cursor-names-tree'
        | 'cwd-inside'
        | 'multiple-claims'
        | 'pointer-gone'
      reason: string
      remedy: string
    }
  | { kind: 'stop'; cause: 'unknown-owner' | 'ownership-unknown'; reason: string; remedy: string }

function absentTreeDecision(
  tree: LifecycleResourceRecord,
  observation: ReleaseObservation,
): Extract<MayReleaseDecision, { kind: 'release' | 'archive-then-release' }> {
  if (tree.observed === 'absent') return { kind: 'release' }
  if (!observation.landed && observation.unpushed > 0) return { kind: 'archive-then-release' }
  return { kind: 'release' }
}

type HolderKind = RunTreeHolderFact['kind']
type KeepingHolderKind = 'live-run' | 'cursor-names-tree' | 'cwd-inside' | 'multiple-claims'
const KEEPING_ORDER: readonly KeepingHolderKind[] = [
  'live-run',
  'cursor-names-tree',
  'cwd-inside',
  'multiple-claims',
]

function holderReason(fact: RunTreeHolderFact): string {
  switch (fact.kind) {
    case 'cursor-names-tree':
      return `${fact.workflow} workflow cursor ${fact.cursorId} names this tree`
    case 'live-run':
      return `run ${fact.runId} is live on this tree`
    case 'terminal-run-owner':
      return `run ${fact.runId} owns this tree`
    case 'cwd-inside':
      return `a process working directory is inside ${fact.path}`
    case 'multiple-claims':
      return `${fact.claimants.length} claims hold this tree: ${fact.claimants.join(', ')}`
    case 'pointer-gone':
      return `the tree pointer is gone with ${fact.work} work`
    case 'unreadable':
      return `could not observe ${fact.what}`
    default: {
      const unreachable: never = fact
      return unreachable
    }
  }
}

function holderFor(
  holders: readonly RunTreeHolderFact[],
  kind: HolderKind,
): RunTreeHolderFact | undefined {
  return holders.find((fact) => fact.kind === kind)
}

function runTreeHolderDecision(
  holders: readonly RunTreeHolderFact[],
): MayReleaseDecision | undefined {
  const unreadable = holderFor(holders, 'unreadable')
  if (unreadable)
    return {
      kind: 'stop',
      cause: 'ownership-unknown',
      reason: `ownership unknown: ${holderReason(unreadable)}`,
      remedy: holderRemedy(unreadable),
    }
  const terminal = holderFor(holders, 'terminal-run-owner')
  const alsoTerminal = terminal ? `; ${holderReason(terminal)}` : ''
  for (const kind of KEEPING_ORDER) {
    const fact = holderFor(holders, kind)
    if (fact)
      return {
        kind: 'keep',
        cause: kind,
        reason: `${kind}: ${holderReason(fact)}${alsoTerminal}`,
        remedy: holderRemedy(fact),
      }
  }
  const gone = holders.find((fact) => fact.kind === 'pointer-gone')
  if (gone?.kind !== 'pointer-gone') return undefined
  if (gone.work === 'none') return { kind: 'archive-then-release' }
  return {
    kind: 'keep',
    cause: 'pointer-gone',
    reason: `pointer-gone: ${holderReason(gone)}${alsoTerminal}`,
    remedy: holderRemedy(gone),
  }
}

export function mayRelease(input: {
  tree: LifecycleResourceRecord
  changeEpoch: number
  changeKey: string
  machine: string
  liveClaims: readonly ReleaseClaim[]
  runTreeHolders?: readonly RunTreeHolderFact[]
  observation: ReleaseObservation
}): MayReleaseDecision {
  const { tree, observation } = input
  if (tree.desired !== 'released')
    return {
      kind: 'keep',
      cause: 'wanted',
      reason: 'wanted: the change still desires this tree present',
      remedy: `${PLATFORM_SLUG} change show ${input.changeKey}`,
    }
  if (tree.machine !== input.machine)
    return {
      kind: 'keep',
      cause: 'other-machine',
      reason: `other machine: ${tree.machine} owns this tree`,
      remedy: `run ${PLATFORM_SLUG} change reconcile ${tree.changeId} on ${tree.machine}`,
    }
  if (tree.epoch < input.changeEpoch)
    return {
      kind: 'keep',
      cause: 'fenced',
      reason: `fenced: tree epoch ${tree.epoch} is older than change epoch ${input.changeEpoch}`,
      remedy: `${PLATFORM_SLUG} change show ${input.changeKey}`,
    }
  if (input.liveClaims.length > 0) {
    const holders = input.liveClaims
      .map((claim) => `${claim.holderKind} ${claim.holderId}`)
      .join(', ')
    return {
      kind: 'keep',
      cause: 'live-claim',
      reason: `live claim: ${holders}`,
      remedy: 'the machine reconciler will retry after the named holder exits',
    }
  }
  const holderDecision = runTreeHolderDecision(input.runTreeHolders ?? [])
  if (holderDecision) return holderDecision
  if (!observation.present) return absentTreeDecision(tree, observation)
  const lockOwner = parseChangeTreeLockReason(observation.lockReason)
  if (!lockOwner || lockOwner.changeId !== input.tree.changeId)
    return {
      kind: 'stop',
      cause: 'unknown-owner',
      reason: `unknown owner: worktree lock says ${observation.lockReason}`,
      remedy: `${PLATFORM_SLUG} change show ${input.changeKey}`,
    }
  if (observation.dirty.length > 0)
    return {
      kind: 'keep',
      cause: 'unique-work',
      reason: `unique work: ${observation.dirty.length} modified or untracked file${
        observation.dirty.length === 1 ? '' : 's'
      }`,
      remedy: `commit the files, or run ${PLATFORM_SLUG} tree reclaim ${input.changeKey}`,
    }
  if (!observation.landed && observation.unpushed > 0) return { kind: 'archive-then-release' }
  return { kind: 'release' }
}
