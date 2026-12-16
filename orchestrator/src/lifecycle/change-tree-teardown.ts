// concern: lifecycle change tree teardown
/** Applies an allowed change-tree release in the one fixed teardown order. */

import type { MayReleaseDecision } from './may-release.ts'

export type ChangeTreeTeardownPorts = {
  teardownChildren(): Promise<void>
  archiveBranch(): Promise<void>
  refreshDecision(): Promise<{ decision: MayReleaseDecision; present: boolean }>
  unlock(): Promise<void>
  removePlain(): Promise<{ ok: true } | { ok: false; message: string }>
  recordKeep(message: string): Promise<void>
  deleteBranch(): Promise<void>
  observeAbsent(): Promise<void>
}

export type ChangeTreeTeardownResult =
  | { kind: 'released' }
  | { kind: 'kept'; decision: MayReleaseDecision }
  | { kind: 'kept'; message: string }

export class LiveClaimRemovalError extends Error {
  readonly code = 'lifecycle_remove_live_claim'
}

export async function teardownChangeTree(input: {
  decision: Extract<MayReleaseDecision, { kind: 'release' | 'archive-then-release' }>
  landed: boolean
  unpushed: number
  ports: ChangeTreeTeardownPorts
}): Promise<ChangeTreeTeardownResult> {
  const beforeChildren = await input.ports.refreshDecision()
  if (
    beforeChildren.decision.kind !== 'release' &&
    beforeChildren.decision.kind !== 'archive-then-release'
  )
    return { kind: 'kept', decision: beforeChildren.decision }

  await input.ports.teardownChildren()
  const archived = beforeChildren.decision.kind === 'archive-then-release'
  if (archived) await input.ports.archiveBranch()

  const beforeUnlock = await input.ports.refreshDecision()
  if (
    beforeUnlock.decision.kind !== 'release' &&
    beforeUnlock.decision.kind !== 'archive-then-release'
  )
    return { kind: 'kept', decision: beforeUnlock.decision }

  if (beforeUnlock.present) {
    await input.ports.unlock()
    const removed = await input.ports.removePlain()
    if (!removed.ok) {
      await input.ports.recordKeep(removed.message)
      return { kind: 'kept', message: removed.message }
    }
  }
  if (input.landed || archived || input.unpushed === 0) await input.ports.deleteBranch()
  await input.ports.observeAbsent()
  return { kind: 'released' }
}
