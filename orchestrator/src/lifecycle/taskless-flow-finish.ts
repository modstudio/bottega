// concern: finish evidence for a flow without a task

import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
  LifecycleCloseOutcome,
} from '../../../shared/lifecycle-contract.ts'
import { changeLeaseHeld } from './change-lease.ts'

type FlowLease = Pick<LifecycleChangeRecord, 'ownerSession' | 'leaseUntil'>
type Attempt = Pick<LifecycleAttemptRecord, 'stage' | 'status' | 'endedAt'>

export function tasklessFlowFinish(
  attempts: readonly Attempt[],
  lease: FlowLease,
  now: number,
):
  | { kind: 'keep'; reason: string }
  | { kind: 'close'; outcome: LifecycleCloseOutcome; reason: string } {
  // Teardown records maintenance attempts in clean, outside the taskless flow's steps.
  const steps = attempts.filter((attempt) => attempt.stage !== 'clean')
  const open = steps.find(({ status }) => status === 'running' || status === 'waiting')
  if (open) return { kind: 'keep', reason: `a step is ${open.status}` }
  if (!steps.length) {
    if (lease.ownerSession !== null && changeLeaseHeld(lease, lease.ownerSession, now))
      return { kind: 'keep', reason: `live lease held by session ${lease.ownerSession}` }
    return { kind: 'close', outcome: 'abandoned', reason: 'no step started and no lease is live' }
  }
  const ended = steps
    .filter((attempt) => attempt.endedAt !== null)
    .sort((a, b) => Date.parse(b.endedAt!) - Date.parse(a.endedAt!))[0]
  if (ended?.status === 'done')
    return { kind: 'close', outcome: 'done', reason: 'last step is done' }
  if (ended?.status === 'failed')
    return { kind: 'close', outcome: 'abandoned', reason: 'last step failed' }
  return {
    kind: 'keep',
    reason: ended ? `last step is ${ended.status}` : 'no step has a recorded end',
  }
}
