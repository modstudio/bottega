// concern: finished change close service
/** Closes eligible changes with a fresh decision under their write lease. */

import type { LifecycleCloseWrite } from '../../../shared/lifecycle-contract.ts'
import {
  type ChangeCloseDecision,
  type ChangeCloseFacts,
  decideChangeClose,
  liveChangeLease,
} from './change-close-decision.ts'

type ClosePorts = {
  read(): Promise<ChangeCloseFacts>
  take(session: string): Promise<{ epoch: number }>
  release(session: string, epoch: number): Promise<unknown>
  close(write: LifecycleCloseWrite): Promise<unknown>
}

export async function closeFinishedChange(
  ports: ClosePorts,
  dryRun: boolean,
): Promise<ChangeCloseDecision> {
  const initial = await ports.read()
  const decision = decideChangeClose(initial)
  if (dryRun || decision.kind === 'keep') return decision
  const session = initial.session
  if (!session) throw new Error('change close requires an attributed session')
  const reuse =
    initial.change.ownerSession === session && liveChangeLease(initial.change, initial.now)
  const epoch = reuse ? initial.change.epoch : (await ports.take(session)).epoch
  let closed = false
  try {
    const current = await ports.read()
    const confirmed = decideChangeClose(current)
    if (confirmed.kind === 'keep') return confirmed
    if (
      current.change.ownerSession !== session ||
      current.change.epoch !== epoch ||
      !liveChangeLease(current.change, current.now)
    )
      throw new Error('change close lost its lease')
    await ports.close({ session, epoch, outcome: confirmed.outcome })
    closed = true
    return confirmed
  } finally {
    if (!reuse && !closed) await ports.release(session, epoch)
  }
}
