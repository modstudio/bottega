// concern: deciding whether an expired orphan's Git worktree lock may be released
/** Pure lock-ownership ruling for an expired registered worktree. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { parseChangeTreeLockReason } from '../lifecycle/tree-identity.ts'

export type RecordedChangeLookup =
  | { outcome: 'not-read' }
  | { outcome: 'recorded' }
  | { outcome: 'absent' }
  | { outcome: 'failed'; detail: string }

export type OrphanChangeLockDecision =
  | { action: 'archive'; permittedLockReason?: string }
  | { action: 'lookup'; changeId: string }
  | {
      action: 'keep'
      owner: 'change' | 'failed observation' | 'foreign lock'
      changeId?: string
      lockReason: string | null
      detail: string
      failed: boolean
    }

export function orphanChangeLockDecision(input: {
  locked: boolean
  lockReason: string | null
  folderName: string
  lookup: RecordedChangeLookup
}): OrphanChangeLockDecision {
  if (!input.locked) return { action: 'archive' }
  const parsed = parseChangeTreeLockReason(input.lockReason)
  if (!parsed || input.folderName !== `orch-${parsed.changeId}`)
    return {
      action: 'keep',
      owner: 'foreign lock',
      lockReason: input.lockReason,
      detail:
        input.lockReason === null
          ? 'the worktree lock has no reason'
          : 'the lock is not owned by this orphan tree',
      failed: false,
    }
  if (input.lookup.outcome === 'not-read') return { action: 'lookup', changeId: parsed.changeId }
  if (input.lookup.outcome === 'recorded')
    return {
      action: 'keep',
      owner: 'change',
      changeId: parsed.changeId,
      lockReason: input.lockReason,
      detail: `recorded change ${parsed.changeId} owns the worktree`,
      failed: false,
    }
  if (input.lookup.outcome === 'failed')
    return {
      action: 'keep',
      owner: 'failed observation',
      changeId: parsed.changeId,
      lockReason: input.lockReason,
      detail: `could not read lifecycle changes for ${parsed.changeId}: ${input.lookup.detail}`,
      failed: true,
    }
  return {
    action: 'archive',
    permittedLockReason: `${PLATFORM_SLUG} ${parsed.changeId} e${parsed.epoch}`,
  }
}
