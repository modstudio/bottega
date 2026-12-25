// concern: deciding whether an expired orphan's Git worktree lock may be released
/** Pure lock-ownership ruling for an expired registered worktree. */

import { parseChangeTreeLockReason } from '../lifecycle/tree-identity.ts'

export type RecordedChangeLookup =
  | { outcome: 'not-read' }
  | { outcome: 'recorded' }
  | { outcome: 'absent' }
  | { outcome: 'failed'; detail: string }

export type OrphanChangeLockDecision =
  | { action: 'archive'; permittedLockReason?: string }
  | { action: 'lookup'; changeId: string }
  | { action: 'release'; changeId: string }
  | {
      action: 'keep'
      owner: 'failed observation' | 'foreign lock'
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
  expectedLock?: { locked: boolean; lockReason: string | null }
}): OrphanChangeLockDecision {
  if (
    input.expectedLock &&
    (input.locked !== input.expectedLock.locked ||
      input.lockReason !== input.expectedLock.lockReason)
  )
    return {
      action: 'keep',
      owner: 'failed observation',
      lockReason: input.lockReason,
      detail: 'the worktree lock changed before its owner could be read',
      failed: true,
    }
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
  if (input.lookup.outcome === 'recorded') return { action: 'release', changeId: parsed.changeId }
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
    permittedLockReason: input.lockReason!,
  }
}
