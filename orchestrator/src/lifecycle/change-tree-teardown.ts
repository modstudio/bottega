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
  ports: ChangeTreeTeardownPorts
}): Promise<ChangeTreeTeardownResult> {
  await input.ports.teardownChildren()
  const archived = input.decision.kind === 'archive-then-release'
  if (archived) await input.ports.archiveBranch()

  const fresh = await input.ports.refreshDecision()
  if (fresh.decision.kind === 'keep') {
    if (fresh.decision.reason.startsWith('live claim:'))
      throw new LiveClaimRemovalError(fresh.decision.reason)
    return { kind: 'kept', decision: fresh.decision }
  }
  if (fresh.decision.kind === 'stop') return { kind: 'kept', decision: fresh.decision }

  if (fresh.present) {
    await input.ports.unlock()
    const removed = await input.ports.removePlain()
    if (!removed.ok) {
      await input.ports.recordKeep(removed.message)
      return { kind: 'kept', message: removed.message }
    }
  }
  if (input.landed || archived) await input.ports.deleteBranch()
  await input.ports.observeAbsent()
  return { kind: 'released' }
}
