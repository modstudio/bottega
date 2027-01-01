// concern: lifecycle flow transitions
import { isDeepStrictEqual } from 'node:util'
import {
  attemptTransitionAllowed,
  type LifecycleAttemptRecord,
  type LifecycleFlowMove,
  type LifecycleFlowPosition,
  lifecycleAttemptHasRequiredTask,
} from '../../../shared/lifecycle-contract.ts'
import { furthestLifecycleStage } from '../../../shared/lifecycle-stages.ts'
import {
  LifecycleMoveRefusal,
  lifecycleRefusal,
  lifecycleMoveRefusal as moveRefusal,
} from './record-lifecycle-refusal.ts'

type Change = LifecycleFlowPosition['change']
type Attempt = LifecycleAttemptRecord
type Patch = Pick<Attempt, 'status' | 'outputs' | 'waitName' | 'waitPayload'>

export function lifecycleStageAfterMove(
  current: Change['currentStage'],
  open: LifecycleFlowMove['open'],
) {
  if (!open) return current
  return open.resetStage ? open.stage : furthestLifecycleStage(current, open.stage)
}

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
  const outputs = input.record ? input.record.outputs : attempt.outputs
  if (input.resume)
    return {
      status: 'running',
      outputs: input.record ? outputs : input.resume.outputs,
      waitName: null,
      waitPayload: null,
    }
  if (input.wait)
    return {
      status: 'waiting',
      outputs,
      waitName: input.wait.name,
      waitPayload: input.wait.payload,
    }
  return {
    status: attempt.status,
    outputs,
    waitName: attempt.waitName,
    waitPayload: attempt.waitPayload,
  }
}

/** The pin a move stores, or null when it changes nothing. Only the first pin or task assignment sets the mode. */
export function changedPin(change: Change, pin: LifecycleFlowMove['pin'], assigning: boolean) {
  if (!pin) return null
  if (
    assigning &&
    ((change.workflowVersionId && pin.workflowVersionId !== change.workflowVersionId) ||
      (change.catalogueVersionId && pin.catalogueVersionId !== change.catalogueVersionId))
  )
    stale(change)
  const mode = change.workflowVersionId && !assigning ? change.mode : (pin.mode ?? change.mode)
  const stored = {
    mode: change.mode,
    workflowVersionId: change.workflowVersionId,
    catalogueVersionId: change.catalogueVersionId,
    arguments: change.arguments,
    stepPlan: change.stepPlan,
  }
  return isDeepStrictEqual({ ...pin, mode }, stored) ? null : { ...pin, mode }
}

function stale(change: Change): never {
  throw new LifecycleMoveRefusal(moveRefusal.stale(change.id))
}

function checkExpected(change: Change, input: LifecycleFlowMove, open: Attempt | null) {
  if (
    input.expect &&
    (open?.id !== input.expect.attemptId || open.updatedAt !== input.expect.updatedAt)
  )
    stale(change)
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

function namedPatch(change: Change, input: LifecycleFlowMove, named: Attempt | null) {
  const namedParts = [input.close, input.resume, input.wait, input.record]
  if (!namedParts.some(Boolean)) return undefined
  if (
    !change.workflowVersionId ||
    !named?.step ||
    namedParts.some((part) => part && part.attemptId !== named.id)
  )
    stale(change)
  return transition(input, named)
}

export function decideLifecycleMove(
  change: Change,
  input: LifecycleFlowMove,
  attempts: { current: Attempt | null; keyed: Attempt | null; named: Attempt | null },
  pin: ReturnType<typeof changedPin>,
) {
  const open = change.workflowVersionId ? attempts.current : null
  const { named } = attempts
  if (input.pin && !change.workflowVersionId && attempts.current)
    throw new LifecycleMoveRefusal(moveRefusal.open(change.id))
  const repeatedOpen = isRepeatedOpen(change, input, attempts.keyed)
  const patch = namedPatch(change, input, named)
  if (repeatedOpen) {
    if ((input.close && (!named || !patch || !same(named, patch))) || pin) stale(change)
    return { repeat: true as const, open }
  }
  if (!input.open && named && patch && same(named, patch) && !pin) {
    if (!input.record || open?.id === named.id) return { repeat: true as const, open }
  }
  if (isRepeatedPin(input, pin, patch)) return { repeat: true as const, open }
  checkExpected(change, input, open)
  checkOpen(change, input, open)
  if (patch && !canPatch(input, named, open, patch)) stale(change)
  return { repeat: false as const, open, patch }
}

function isRepeatedPin(
  input: LifecycleFlowMove,
  pin: ReturnType<typeof changedPin>,
  patch?: Patch,
) {
  return (
    input.pin &&
    !patch &&
    !input.open &&
    !input.obligations &&
    !input.texts &&
    !input.copies &&
    !pin
  )
}

function canPatch(
  input: LifecycleFlowMove,
  named: Attempt | null,
  open: Attempt | null,
  patch: Patch,
) {
  if (!named || open?.id !== named.id) return false
  if (input.close || input.wait || input.resume)
    return (
      attemptTransitionAllowed(named.status, input.resume ? 'running' : patch.status) ||
      Boolean(
        input.expect &&
          input.wait &&
          named.status === 'waiting' &&
          named.waitName === patch.waitName,
      )
    )
  return true
}
