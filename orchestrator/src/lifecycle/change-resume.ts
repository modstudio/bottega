// concern: lifecycle change resume
/** Takes a change lease, rebinds its cursor, and reports the authoritative resume position. */

import type { LifecycleStage } from '../../../shared/lifecycle-stages.ts'
import type { LifecycleAction } from './lifecycle-next.ts'
import type { LifecycleService } from './lifecycle-service.ts'

export type ChangeResumeResult = {
  changeId: string
  epoch: number
  leaseUntil: string
  action: LifecycleAction
  actionStage: LifecycleStage | null
  cursor: { cursor: number; step: string; lifecycleStage: string | null } | null
  stageMismatch: boolean
}

export async function resumeChange(input: {
  projectId: string
  taskKey: string
  session: string
  machine: string
  ttlSeconds: number
  now: string
  destination: { destinationSpaceId: string }
  lifecycle: LifecycleService
  rebind(changeId: string): Promise<ChangeResumeResult['cursor']>
}): Promise<ChangeResumeResult> {
  const change = await input.lifecycle.openForTask(
    { projectId: input.projectId, taskKey: input.taskKey },
    input.destination,
  )
  if (!change)
    throw new Error(`no open change is recorded for ${input.taskKey}; compose plan-task first`)
  const lease = await input.lifecycle.takeLease(
    change.id,
    { session: input.session, machine: input.machine, ttlSeconds: input.ttlSeconds },
    input.destination,
  )
  const leased = {
    ...change,
    ownerSession: input.session,
    ownerMachine: input.machine,
    epoch: lease.epoch,
    leaseUntil: lease.leaseUntil,
  }
  const attempts = await input.lifecycle.attempts({ changeId: change.id }, input.destination)
  const action = input.lifecycle.next(leased, attempts, {
    now: input.now,
    skipped: [],
    answeredWaits: [],
    rulings: [],
  })
  const cursor = await input.rebind(change.id)
  const actionStage = 'stage' in action ? action.stage : null
  return {
    changeId: change.id,
    epoch: lease.epoch,
    leaseUntil: lease.leaseUntil,
    action,
    actionStage,
    cursor,
    stageMismatch: cursor !== null && actionStage !== null && cursor.lifecycleStage !== actionStage,
  }
}
