// concern: lifecycle change tree teardown
/** Applies an allowed change-tree release in the one fixed teardown order. */

import type { MayReleaseDecision, ReleaseObservation } from './may-release.ts'

export type ChangeTreeTeardownPorts = {
  teardownChildren(): Promise<void>
  archiveBranch(): Promise<void>
  refreshDecision(): Promise<{ decision: MayReleaseDecision; observation: ReleaseObservation }>
  unlock(): Promise<void>
  relock(): Promise<void>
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
  ports: ChangeTreeTeardownPorts
}): Promise<ChangeTreeTeardownResult> {
  const beforeChildren = await input.ports.refreshDecision()
  if (
    beforeChildren.decision.kind !== 'release' &&
    beforeChildren.decision.kind !== 'archive-then-release'
  )
    return { kind: 'kept', decision: beforeChildren.decision }

  await input.ports.teardownChildren()
  let archived = beforeChildren.decision.kind === 'archive-then-release'
  if (archived) await input.ports.archiveBranch()

  const beforeUnlock = await input.ports.refreshDecision()
  if (
    beforeUnlock.decision.kind !== 'release' &&
    beforeUnlock.decision.kind !== 'archive-then-release'
  )
    return { kind: 'kept', decision: beforeUnlock.decision }

  if (beforeUnlock.decision.kind === 'archive-then-release' && !archived) {
    await input.ports.archiveBranch()
    archived = true
  }

  if (beforeUnlock.observation.present) {
    await input.ports.unlock()
    let removed: Awaited<ReturnType<ChangeTreeTeardownPorts['removePlain']>>
    try {
      removed = await input.ports.removePlain()
    } catch (cause) {
      await input.ports.relock()
      throw cause
    }
    if (!removed.ok) {
      await input.ports.relock()
      await input.ports.recordKeep(removed.message)
      return { kind: 'kept', message: removed.message }
    }
  }
  if (beforeUnlock.observation.landed || archived || beforeUnlock.observation.unpushed === 0)
    await input.ports.deleteBranch()
  await input.ports.observeAbsent()
  return { kind: 'released' }
}
