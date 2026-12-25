// concern: cleanup-sweep-decisions

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { isOperatorSession } from '../../../shared/caller-classification.ts'
import { TERMINAL_RUN_STATUS_SET } from '../run/run-status.ts'
import type { WorktreeRetentionEnd } from '../worktree/unregistered-tree-expiry.ts'
export const UNJUDGED_OWNER_WINDOW_MS = 3 * 24 * 60 * 60 * 1000

/** Every cleanup hold names either who owns it or the time at which it ends. */
export type SweepHoldEnd = WorktreeRetentionEnd

export type ConversationProjectMember = {
  record_id: string
  projectRecordId: string | null
}
export type ConversationProjectOwnershipRuling =
  | { outcome: 'owned' }
  | { outcome: 'unknown'; reason: string }

/** Authorize cleanup only when the root, every turn, and the requested project agree. */
export function decideConversationProjectOwnership(input: {
  root: ConversationProjectMember
  members: readonly ConversationProjectMember[]
  expectedProjectRecordId: string
}): ConversationProjectOwnershipRuling {
  const { root, members, expectedProjectRecordId } = input
  if (root.projectRecordId === null)
    return {
      outcome: 'unknown',
      reason: `conversation root ${root.record_id} project UUID is missing; members ${members.map((member) => `${member.record_id}=${member.projectRecordId ?? 'missing'}`).join(', ')}`,
    }
  if (root.projectRecordId !== expectedProjectRecordId)
    return {
      outcome: 'unknown',
      reason: `conversation root ${root.record_id} project UUID ${root.projectRecordId} does not match project ${expectedProjectRecordId}`,
    }
  const conflicts = members.filter(
    (member) =>
      member.record_id !== root.record_id && member.projectRecordId !== root.projectRecordId,
  )
  if (conflicts.length)
    return {
      outcome: 'unknown',
      reason: `${conflicts.map((member) => `run ${member.record_id} project UUID ${member.projectRecordId ?? 'missing'}`).join(', ')} conflicts with root ${root.record_id} project UUID ${root.projectRecordId}`,
    }
  return { outcome: 'owned' }
}

export type AbsentClaimFacts = {
  probe: 'present' | 'absent' | 'failed'
  owningRepository: 'known' | 'unknown-present' | 'unknown-absent'
  allTurnsTerminal: boolean
  liveLeaseOrPid: boolean
  landingInFlight: boolean
  branchKept: boolean
  recordedTip: string | null
  recordedTipProbe: 'present' | 'absent' | 'failed'
}

export type AbsentClaimRuling =
  | { action: 'settle-absent' | 'settle-retained' | 'restore-retained' | 'release-lost-tip' }
  | { action: 'keep'; reason: string }

function decideKeptBranch(facts: AbsentClaimFacts): AbsentClaimRuling {
  if (facts.probe === 'present') return { action: 'settle-retained' }
  if (!facts.recordedTip) return { action: 'release-lost-tip' }
  if (facts.recordedTipProbe === 'present') return { action: 'restore-retained' }
  if (facts.recordedTipProbe === 'failed') {
    return { action: 'keep', reason: 'recorded tip probe failed' }
  }
  return { action: 'release-lost-tip' }
}

/** Decide whether one claimed resource is known to have disappeared after its conversation ended. */
export function decideAbsentClaim(facts: AbsentClaimFacts): AbsentClaimRuling {
  if (facts.owningRepository === 'unknown-present')
    return { action: 'keep', reason: 'owning repository unknown' }
  if (facts.probe === 'failed') return { action: 'keep', reason: 'absence probe failed' }
  if (facts.probe === 'present' && !facts.branchKept)
    return { action: 'keep', reason: 'resource is present' }
  if (!facts.allTurnsTerminal) return { action: 'keep', reason: 'conversation has a live turn' }
  if (facts.liveLeaseOrPid)
    return { action: 'keep', reason: 'conversation has a live lease or pid' }
  if (facts.landingInFlight) return { action: 'keep', reason: 'landing is in flight' }
  if (facts.branchKept) return decideKeptBranch(facts)
  return { action: 'settle-absent' }
}

export type UnjudgedOwnerFacts = {
  ownerSessionId: string | null
  ownerLastSeenAt: number | null
  runLastActivityAt: number
  coordinatorRun?: boolean
  now: number
  windowMs: number
}

export function ownerIsGone(facts: UnjudgedOwnerFacts): boolean {
  if (facts.ownerSessionId === null) return true
  const ownerLastActivity =
    isOperatorSession(facts.ownerSessionId) && facts.coordinatorRun
      ? facts.runLastActivityAt
      : Math.max(facts.ownerLastSeenAt ?? -Infinity, facts.runLastActivityAt)
  return facts.now - ownerLastActivity > facts.windowMs
}

/** Decide whether an owed judgment still has a live-enough owner to provide it. */
export function shouldExpireUnjudgedOwner(facts: UnjudgedOwnerFacts): boolean {
  return ownerIsGone(facts)
}

export const UNATTENDED_RECLAIM_KINDS = [
  'stale-run',
  'process',
  'ref-guard',
  'retained-ref',
  'sandbox',
] as const

export type UnattendedReclaimKind = (typeof UNATTENDED_RECLAIM_KINDS)[number]
export type UnattendedReclaimFacts = UnjudgedOwnerFacts & {
  kind: string
  liveness: 'dead' | 'live' | 'unknown'
  uncommittedWork: boolean | 'unknown'
  runRecordExists: boolean
}
export type UnattendedReclaimRuling = { action: 'allow' } | { action: 'keep'; reason: string }

/** Decide whether residue is safe for the scheduled, non-interactive reclaim pass. */
export function decideUnattendedReclaim(facts: UnattendedReclaimFacts): UnattendedReclaimRuling {
  if (!UNATTENDED_RECLAIM_KINDS.some((kind) => kind === facts.kind))
    return { action: 'keep', reason: 'residue kind is not allowed for unattended reclaim' }
  if (!facts.runRecordExists) return { action: 'keep', reason: 'run record is absent' }
  if (!ownerIsGone(facts)) return { action: 'keep', reason: 'owner session is not gone' }
  if (facts.liveness !== 'dead')
    return { action: 'keep', reason: `${facts.liveness} liveness is not dead` }
  if (facts.uncommittedWork !== false)
    return { action: 'keep', reason: 'uncommitted work is present or could not be inspected' }
  return { action: 'allow' }
}

export function isSweepCandidate(input: {
  status: string
  worktree: string | null
  closeOutOutcome: string | null
}): boolean {
  return (
    TERMINAL_RUN_STATUS_SET.has(input.status) &&
    (input.worktree !== null || ['held', 'failed'].includes(input.closeOutOutcome ?? ''))
  )
}

export type RecordedRunPointerFacts = { pointerUnchanged: boolean }
export type RecordedRunPointerRuling = { action: 'skip' | 'proceed' }

/** Decide whether a recorded row still names the tree selected by the sweep query. */
export function decideRecordedRunPointer(facts: RecordedRunPointerFacts): RecordedRunPointerRuling {
  return { action: facts.pointerUnchanged ? 'proceed' : 'skip' }
}

export type RecordedRunPreInventoryFacts = {
  inventory: 'unavailable' | 'ok' | 'not-needed'
}
export type RecordedRunPreInventoryRuling =
  | { action: 'proceed'; cleanupFailed: false }
  | {
      action: 'keep'
      keepReason: 'inventory unavailable'
      presentationError: 'inventory unavailable'
      cleanupFailed: true
    }

/** Decide whether close-out may begin after the optional pre-removal inventory. */
export function decideRecordedRunPreInventory(
  facts: RecordedRunPreInventoryFacts,
): RecordedRunPreInventoryRuling {
  if (facts.inventory === 'unavailable') {
    return {
      action: 'keep',
      keepReason: 'inventory unavailable',
      presentationError: 'inventory unavailable',
      cleanupFailed: true,
    }
  }
  return { action: 'proceed', cleanupFailed: false }
}

export type RecordedRunCloseOutFacts = {
  dry: boolean
  outcome: 'released' | 'forgotten' | 'held' | 'live' | 'absent' | 'failed'
  detail: string
}
export type RecordedRunCloseOutRuling =
  | { action: 'report'; cleanupFailed: false }
  | {
      action: 'proceed'
      closeOutcome: 'released' | 'absent'
      cleanupFailed: false
    }
  | { action: 'keep'; keepReason: string; cleanupFailed: false }
  | {
      action: 'fail'
      keepReason: string
      presentationError: string
      cleanupFailed: true
    }

/** Decide a completed close-out before any required post-removal inventory. */
export function decideRecordedRunCloseOut(
  facts: RecordedRunCloseOutFacts,
): RecordedRunCloseOutRuling {
  if (
    (facts.dry || facts.outcome === 'forgotten') &&
    ['released', 'absent', 'forgotten'].includes(facts.outcome)
  ) {
    return { action: 'report', cleanupFailed: false }
  }
  if (facts.outcome === 'released' || facts.outcome === 'absent') {
    return {
      action: 'proceed',
      closeOutcome: facts.outcome,
      cleanupFailed: false,
    }
  }
  const keepReason = facts.detail.startsWith('held by explicit --keep-tree')
    ? `held by explicit --keep-tree; clear with ${PLATFORM_SLUG} run discard <run-id>`
    : facts.detail
  if (facts.outcome === 'failed') {
    return {
      action: 'fail',
      keepReason,
      presentationError: facts.detail,
      cleanupFailed: true,
    }
  }
  return { action: 'keep', keepReason, cleanupFailed: false }
}

export type RecordedRunPostInventoryFacts = {
  closeOutcome: 'released' | 'absent'
  inventory: 'unavailable' | 'empty' | 'leaked'
}
export type RecordedRunPostInventoryRuling =
  | {
      action: 'inventory-unavailable'
      keepReason: 'inventory unavailable'
      presentationError: 'inventory unavailable'
      cleanupFailed: true
    }
  | {
      action: 'leak'
      keepReason: 'leaked Docker resources'
      presentationError: 'remove tool leaked Docker resources'
      cleanupFailed: true
    }
  | { action: 'released' | 'absent'; cleanupFailed: false }

/** Decide a recorded row after the removal tool has completed and resources are inventoried. */
export function decideRecordedRunPostInventory(
  facts: RecordedRunPostInventoryFacts,
): RecordedRunPostInventoryRuling {
  if (facts.inventory === 'unavailable') {
    return {
      action: 'inventory-unavailable',
      keepReason: 'inventory unavailable',
      presentationError: 'inventory unavailable',
      cleanupFailed: true,
    }
  }
  if (facts.inventory === 'leaked') {
    return {
      action: 'leak',
      keepReason: 'leaked Docker resources',
      presentationError: 'remove tool leaked Docker resources',
      cleanupFailed: true,
    }
  }
  return { action: facts.closeOutcome, cleanupFailed: false }
}

export type FilesystemOrphanCandidateFacts = {
  projectName: string
  marker: 'present' | 'absent' | 'unreadable'
  markerRunId: string | null
  nameRunId: string | null
  run: 'absent' | 'terminal' | 'live'
  ownership: 'owned' | 'unknown'
  orchOwned: boolean
  readerClone: boolean
  alive: boolean
  removable: boolean
  removalDetail: string
  uniqueCommitCount: number | null
  dirty: boolean
  dirtyDetail: string
  dry: boolean
}

export type FilesystemOrphanCandidateRuling =
  | ({ action: 'keep'; keepLine: string; keepReason: string } & SweepHoldEnd)
  | { action: 'dry-would-reclaim' }
  | { action: 'reclaim' }

const MANUAL_OR_ESCALATE = 'inspect the tree and remove it by hand, or escalate'

function orphanKeepReason(detail: string): string {
  return /^has commits not reachable from /.test(detail) ? 'holds commits not on trunk' : detail
}

function decideMarkedFilesystemOrphan(
  facts: FilesystemOrphanCandidateFacts,
): FilesystemOrphanCandidateRuling {
  if (facts.marker === 'unreadable') {
    return {
      action: 'keep',
      keepLine: 'kept: no UUID ownership marker',
      keepReason: 'ownership cannot be attributed',
      owner: 'failed observation: ownership marker is unreadable',
    }
  }
  if (!facts.markerRunId) {
    return {
      action: 'keep',
      keepLine: 'kept: no UUID ownership marker',
      keepReason: 'ownership cannot be attributed',
      owner: 'failed observation: ownership marker has no run UUID',
    }
  }
  if (facts.run === 'absent') {
    return {
      action: 'keep',
      keepLine: 'kept: marker UUID has no run record',
      keepReason: 'ownership cannot be attributed',
      owner: `failed observation: run ${facts.markerRunId} has no record`,
    }
  }
  if (!facts.orchOwned) {
    return {
      action: 'keep',
      keepLine: 'kept: not created by orch',
      keepReason: 'not created by orch',
      owner: `project ${facts.projectName}`,
    }
  }
  if (facts.ownership === 'unknown') {
    return {
      action: 'keep',
      keepLine: 'live — kept',
      keepReason: 'live — kept',
      owner: `failed observation: ownership of run ${facts.markerRunId} is unknown`,
    }
  }
  if (facts.alive) {
    return {
      action: 'keep',
      keepLine: 'live — kept',
      keepReason: 'live — kept',
      owner: facts.markerRunId!,
    }
  }
  if (!facts.removable) {
    return {
      action: 'keep',
      keepLine: facts.removalDetail,
      keepReason: orphanKeepReason(facts.removalDetail),
      owner: 'unique work',
    }
  }
  return { action: facts.dry ? 'dry-would-reclaim' : 'reclaim' }
}

function decideUnmarkedFilesystemOrphan(
  facts: FilesystemOrphanCandidateFacts,
): FilesystemOrphanCandidateRuling {
  if (!facts.nameRunId) {
    return {
      action: 'keep',
      keepLine: 'kept: no UUID ownership marker',
      keepReason: 'ownership cannot be attributed',
      owner: 'failed observation: folder name and marker have no run UUID',
    }
  }
  if (facts.run === 'absent') {
    return {
      action: 'keep',
      keepLine: `kept: unmarked reader clone names run ${facts.nameRunId}, which has no run record; ${MANUAL_OR_ESCALATE}`,
      keepReason: 'ownership cannot be attributed',
      owner: `failed observation: run ${facts.nameRunId} has no record`,
    }
  }
  if (facts.ownership === 'unknown') {
    return {
      action: 'keep',
      keepLine: `kept: unmarked reader clone names run ${facts.nameRunId}, which cannot be attributed to this project; ${MANUAL_OR_ESCALATE}`,
      keepReason: 'run project cannot be attributed',
      owner: `failed observation: project ownership of run ${facts.nameRunId} is unknown`,
    }
  }
  if (facts.run === 'live' || facts.alive) {
    return {
      action: 'keep',
      keepLine: `live — kept; wait for run ${facts.nameRunId} to become terminal, then run ${PLATFORM_SLUG} machine sweep`,
      keepReason: 'live — kept',
      owner: facts.nameRunId,
    }
  }
  if (!facts.readerClone) {
    return {
      action: 'keep',
      keepLine: `kept: unmarked tree named for run ${facts.nameRunId} is not a reader clone of this project; ${MANUAL_OR_ESCALATE}`,
      keepReason: 'not a reader clone of this project',
      owner: `failed observation: ${facts.nameRunId} is not a reader clone of project ${facts.projectName}`,
    }
  }
  if (!facts.removable) {
    return {
      action: 'keep',
      keepLine: `${facts.removalDetail}; ${MANUAL_OR_ESCALATE}`,
      keepReason: facts.removalDetail,
      owner: 'unique work',
    }
  }
  if (facts.uniqueCommitCount === null) {
    return {
      action: 'keep',
      keepLine: `could not count commits not on main; ${MANUAL_OR_ESCALATE}`,
      keepReason: 'unique work could not be inspected',
      owner: 'failed observation: unique work could not be inspected',
    }
  }
  if (facts.uniqueCommitCount > 0) {
    const noun = facts.uniqueCommitCount === 1 ? 'commit' : 'commits'
    return {
      action: 'keep',
      keepLine: `kept: ${facts.uniqueCommitCount} ${noun} exist only in this clone; retain them in main or archive them, then run ${PLATFORM_SLUG} machine sweep`,
      keepReason: 'holds commits that exist only in this clone',
      owner: 'unique work',
    }
  }
  if (facts.dirty) {
    return {
      action: 'keep',
      keepLine: `${facts.dirtyDetail}; preserve or discard those changes, then run ${PLATFORM_SLUG} machine sweep`,
      keepReason: facts.dirtyDetail,
      owner: 'unique work',
    }
  }
  return { action: facts.dry ? 'dry-would-reclaim' : 'reclaim' }
}

/** Decide marker ownership and the stricter fallback for an unmarked run-named reader clone. */
export function decideFilesystemOrphanCandidate(
  facts: FilesystemOrphanCandidateFacts,
): FilesystemOrphanCandidateRuling {
  const ruling =
    facts.marker === 'absent'
      ? decideUnmarkedFilesystemOrphan(facts)
      : decideMarkedFilesystemOrphan(facts)
  return ruling
}

export type FilesystemOrphanUnderLockFacts = {
  claimants: string[]
  sharers: number
  lockedAlive: boolean
}
export type FilesystemOrphanUnderLockRuling =
  | {
      action: 'claimed'
      keepLine: string
      keepReason: 'claimed by run'
      cleanupFailed: false
    }
  | {
      action: 'shared-before'
      keepLine: 'acquired by run(s)'
      keepReason: 'shared with live run(s)'
      cleanupFailed: true
    }
  | {
      action: 'live'
      keepLine: 'live — kept'
      keepReason: 'live — kept'
      cleanupFailed: false
    }
  | { action: 'remove'; cleanupFailed: false }

/** Recheck acquisition and liveness under the cleanup lock before removal. */
export function decideFilesystemOrphanUnderLock(
  facts: FilesystemOrphanUnderLockFacts,
): FilesystemOrphanUnderLockRuling {
  if (facts.claimants.length > 0) {
    return {
      action: 'claimed',
      keepLine: `claimed by run(s) ${facts.claimants.join(', ')} — kept`,
      keepReason: 'claimed by run',
      cleanupFailed: false,
    }
  }
  if (facts.sharers > 0) {
    return {
      action: 'shared-before',
      keepLine: 'acquired by run(s)',
      keepReason: 'shared with live run(s)',
      cleanupFailed: true,
    }
  }
  if (facts.lockedAlive) {
    return {
      action: 'live',
      keepLine: 'live — kept',
      keepReason: 'live — kept',
      cleanupFailed: false,
    }
  }
  return { action: 'remove', cleanupFailed: false }
}

export type FilesystemOrphanAfterRemovalFacts = {
  removed: boolean
  removeDetail: string
  sharers: number
  ownershipRefusal: string | null
  ownershipWarning: string | null
}
export type FilesystemOrphanAfterRemovalRuling =
  | {
      action: 'removal-refused'
      error: string
      keepLine: 'removal refused'
      keepReason: 'removal refused'
      ownershipWarning: string | null
      cleanupFailed: true
    }
  | {
      action: 'shared-after'
      keepLine: 'acquired during cleanup by run(s)'
      keepReason: 'shared with live run(s)'
      ownershipWarning: string | null
      cleanupFailed: true
    }
  | {
      action: 'proceed'
      ownershipWarning: string | null
      cleanupFailed: false
    }

/** Decide whether removal completed without an ownership race or a new live sharer. */
export function decideFilesystemOrphanAfterRemoval(
  facts: FilesystemOrphanAfterRemovalFacts,
): FilesystemOrphanAfterRemovalRuling {
  if (facts.ownershipRefusal || !facts.removed) {
    return {
      action: 'removal-refused',
      error: facts.ownershipRefusal ?? facts.removeDetail,
      keepLine: 'removal refused',
      keepReason: 'removal refused',
      ownershipWarning: facts.ownershipWarning,
      cleanupFailed: true,
    }
  }
  if (facts.sharers > 0) {
    return {
      action: 'shared-after',
      keepLine: 'acquired during cleanup by run(s)',
      keepReason: 'shared with live run(s)',
      ownershipWarning: facts.ownershipWarning,
      cleanupFailed: true,
    }
  }
  return {
    action: 'proceed',
    ownershipWarning: facts.ownershipWarning,
    cleanupFailed: false,
  }
}

export type ProjectSweepDecision =
  | { action: 'run'; environment: { BOTTEGA_HELD_WORKTREES: string }; execute: boolean }
  | { action: 'skip'; reason: string }

/** Decide whether a project's sweep has declared the held-tree safety contract. */
export function decideProjectSweep(input: {
  heldPaths: readonly string[]
  honorsHeld: boolean
  dryRun: boolean
}): ProjectSweepDecision {
  if (input.heldPaths.length && !input.honorsHeld) {
    return {
      action: 'skip',
      reason:
        `held worktrees: ${input.heldPaths.join(', ')}; declare worktree.sweep_honors_held once ` +
        'the project sweep skips every path listed in BOTTEGA_HELD_WORKTREES',
    }
  }
  return {
    action: 'run',
    environment: { BOTTEGA_HELD_WORKTREES: input.heldPaths.join('\n') },
    execute: !input.dryRun,
  }
}

export type FilesystemOrphanAfterInventoryFacts = {
  runIdPresent: boolean
  inventory: 'unavailable' | 'empty' | 'leaked'
}
export type FilesystemOrphanAfterInventoryRuling =
  | {
      action: 'inventory-unavailable'
      keepLine: 'inventory unavailable'
      keepReason: 'inventory unavailable'
      cleanupFailed: true
    }
  | {
      action: 'leaked'
      keepLine: 'leaked Docker resources'
      keepReason: 'leaked Docker resources'
      cleanupFailed: true
    }
  | { action: 'reclaimed'; cleanupFailed: false }

/** Decide final reclamation after the optional run resource inventory. */
export function decideFilesystemOrphanAfterInventory(
  facts: FilesystemOrphanAfterInventoryFacts,
): FilesystemOrphanAfterInventoryRuling {
  if (facts.runIdPresent && facts.inventory === 'unavailable') {
    return {
      action: 'inventory-unavailable',
      keepLine: 'inventory unavailable',
      keepReason: 'inventory unavailable',
      cleanupFailed: true,
    }
  }
  if (facts.runIdPresent && facts.inventory === 'leaked') {
    return {
      action: 'leaked',
      keepLine: 'leaked Docker resources',
      keepReason: 'leaked Docker resources',
      cleanupFailed: true,
    }
  }
  return { action: 'reclaimed', cleanupFailed: false }
}
