// concern: lifecycle may-release decision
/** The only policy that decides whether a recorded change tree may be released. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import {
  HOLDER_PRECEDENCE,
  holderReason,
  holderRemedy,
  holderRole,
  type RunTreeHolderFact,
} from './run-tree-holder.ts'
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
        | 'issue-lease'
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

type KeepingHolder = Exclude<RunTreeHolderFact, { kind: 'unreadable' | 'terminal-run-owner' }>

function isKeepingHolder(fact: RunTreeHolderFact): fact is KeepingHolder {
  return fact.kind !== 'unreadable' && fact.kind !== 'terminal-run-owner'
}

function unknownOwnerStop(fact: RunTreeHolderFact): MayReleaseDecision {
  return {
    kind: 'stop',
    cause: 'ownership-unknown',
    reason: `ownership unknown: ${holderReason(fact)}`,
    remedy: holderRemedy(fact),
  }
}

function keepingHolderDecision(fact: KeepingHolder, alsoTerminal: string): MayReleaseDecision {
  if (fact.kind === 'pointer-gone' && (fact.archiveNow || fact.expired))
    return { kind: 'archive-then-release' }
  return {
    kind: 'keep',
    cause: fact.kind,
    reason: `${fact.kind}: ${holderReason(fact)}${alsoTerminal}`,
    remedy: holderRemedy(fact),
  }
}

export function runTreeHolderDecision(
  holders: readonly RunTreeHolderFact[],
): MayReleaseDecision | undefined {
  const terminal = holders.find((fact) => fact.kind === 'terminal-run-owner')
  const alsoTerminal = terminal ? `; ${holderReason(terminal)}` : ''
  for (const kind of HOLDER_PRECEDENCE) {
    const role = holderRole(kind)
    if (role === 'never-keeps') continue
    const fact = holders.find((candidate) => candidate.kind === kind)
    if (!fact) continue
    // A kind judged as keeping that cannot be kept stops rather than releasing.
    if (role === 'stops' || !isKeepingHolder(fact)) return unknownOwnerStop(fact)
    return keepingHolderDecision(fact, alsoTerminal)
  }
  return undefined
}

export function mayRelease(input: {
  tree: LifecycleResourceRecord
  changeEpoch: number
  changeKey: string | null
  machine: string
  liveClaims: readonly ReleaseClaim[]
  runTreeHolders: readonly RunTreeHolderFact[]
  observation: ReleaseObservation
}): MayReleaseDecision {
  const { tree, observation } = input
  if (tree.desired !== 'released') {
    const holder = runTreeHolderDecision(input.runTreeHolders)
    if (holder?.kind === 'keep' || holder?.kind === 'stop') return holder
    return {
      kind: 'keep',
      cause: 'wanted',
      reason: 'wanted: the change still desires this tree present',
      remedy: `${PLATFORM_SLUG} change show ${input.changeKey ?? tree.changeId}`,
    }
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
      remedy: `${PLATFORM_SLUG} change show ${input.changeKey ?? tree.changeId}`,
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
  const holderDecision = runTreeHolderDecision(input.runTreeHolders)
  if (holderDecision) return holderDecision
  if (!observation.present) return absentTreeDecision(tree, observation)
  const lockOwner = parseChangeTreeLockReason(observation.lockReason)
  if (!lockOwner || lockOwner.changeId !== input.tree.changeId)
    return {
      kind: 'stop',
      cause: 'unknown-owner',
      reason: `unknown owner: worktree lock says ${observation.lockReason}`,
      remedy: `${PLATFORM_SLUG} change show ${input.changeKey ?? tree.changeId}`,
    }
  if (observation.dirty.length > 0)
    return {
      kind: 'keep',
      cause: 'unique-work',
      reason: `unique work: ${observation.dirty.length} modified or untracked file${
        observation.dirty.length === 1 ? '' : 's'
      }`,
      remedy: `commit the files, or run ${PLATFORM_SLUG} tree reclaim ${input.changeKey ?? tree.changeId}`,
    }
  if (!observation.landed && observation.unpushed > 0) return { kind: 'archive-then-release' }
  return { kind: 'release' }
}
