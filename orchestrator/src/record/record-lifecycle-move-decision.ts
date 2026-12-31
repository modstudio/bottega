// concern: lifecycle flow transitions
import { isDeepStrictEqual } from 'node:util'
import {
  attemptTransitionAllowed,
  type LifecycleAttemptRecord,
  type LifecycleFlowMove,
  type LifecycleFlowPosition,
  lifecycleAttemptHasRequiredTask,
} from '../../../shared/lifecycle-contract.ts'
import {
  LifecycleMoveRefusal,
  lifecycleRefusal,
  lifecycleMoveRefusal as moveRefusal,
} from './record-lifecycle-refusal.ts'

type Change = LifecycleFlowPosition['change']
type Attempt = LifecycleAttemptRecord
type Patch = Pick<Attempt, 'status' | 'outputs' | 'waitName' | 'waitPayload'>

const same = (a: Attempt, patch: Patch) =>
  a.status === patch.status &&
  a.waitName === patch.waitName &&
  isDeepStrictEqual(a.waitPayload, patch.waitPayload) &&
  isDeepStrictEqual(a.outputs, patch.outputs)

function transition(input: LifecycleFlowMove, attempt: Attempt): Patch {
  if (input.close)
    return {
      status: input.close.status,
      outputs: input.close.outputs,
      waitName: null,
      waitPayload: null,
    }
  if (input.resume)
    return { status: 'running', outputs: input.resume.outputs, waitName: null, waitPayload: null }
  return {
    status: 'waiting',
    outputs: attempt.outputs,
    waitName: input.wait!.name,
    waitPayload: input.wait!.payload,
  }
}

function checkOpen(change: Change, input: LifecycleFlowMove, open: Attempt | null) {
  if (!input.open) return
  const { id } = change
  const missing =
    change.number === null
      ? 'a flow number'
      : change.outcome !== null
        ? 'an unset outcome'
        : !change.workflowVersionId && !input.pin
          ? 'a workflow pin'
          : null
  if (missing) throw new LifecycleMoveRefusal(moveRefusal.notOpen(id, missing))
  if (!lifecycleAttemptHasRequiredTask(change.taskKey, input.open.stage))
    throw new LifecycleMoveRefusal(lifecycleRefusal.taskRequired(id))
  if (open && !input.close) throw new LifecycleMoveRefusal(moveRefusal.open(id))
}

function isRepeatedOpen(change: Change, input: LifecycleFlowMove, holder: Attempt | null) {
  if (!input.open || !holder) return false
  const sameStep = holder.stage === input.open.stage && holder.step === input.open.step
  if (!change.workflowVersionId || !sameStep)
    throw new LifecycleMoveRefusal(lifecycleRefusal.idempotencyKeyUsed(change.id, holder))
  return true
}

export function decideLifecycleMove(
  change: Change,
  input: LifecycleFlowMove,
  attempts: { current: Attempt | null; keyed: Attempt | null; named: Attempt | null },
) {
  const { id, workflowVersionId } = change
  const open = workflowVersionId ? attempts.current : null
  if (input.pin && !workflowVersionId && attempts.current)
    throw new LifecycleMoveRefusal(moveRefusal.open(id))
  if (isRepeatedOpen(change, input, attempts.keyed)) return { repeat: true as const, open }
  checkOpen(change, input, open)
  if (!input.close && !input.wait && !input.resume) return { repeat: false as const, open }
  const { named } = attempts
  if (
    !workflowVersionId ||
    !named?.step ||
    (input.resume && input.close && input.resume.attemptId !== input.close.attemptId)
  )
    throw new LifecycleMoveRefusal(moveRefusal.stale(id))
  const patch = transition(input, named)
  if (!input.open && same(named, patch)) return { repeat: true as const, open }
  const next = input.resume ? 'running' : patch.status
  if (open?.id !== named.id || !attemptTransitionAllowed(named.status, next))
    throw new LifecycleMoveRefusal(moveRefusal.stale(id))
  return { repeat: false as const, open, patch }
}
