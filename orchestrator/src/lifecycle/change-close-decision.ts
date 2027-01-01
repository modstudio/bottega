// concern: finished change close decision
/** Chooses whether a change can close using observed ownership and recorded finish evidence. */

import {
  isPinnedFlow,
  type LifecycleAttemptRecord,
  type LifecycleChangeRecord,
  type LifecycleCloseOutcome,
  type LifecycleFlowPosition,
  type LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import type { LifecycleStage } from '../../../shared/lifecycle-stages.ts'
import type { StatusCategory } from '../../../shared/tracker-status-category.ts'
import { foreignChangeLeaseHeld } from './change-lease.ts'
import { tasklessFlowFinish } from './taskless-flow-finish.ts'

export type ChangeCloseFacts = {
  change: LifecycleChangeRecord & Pick<LifecycleFlowPosition['change'], 'workflowVersionId'>
  attempts: ReadonlyMap<LifecycleStage, LifecycleAttemptRecord>
  /** Every attempt, because a flow without a task has many in one stage. */
  flowAttempts: readonly LifecycleAttemptRecord[]
  resources: readonly LifecycleResourceRecord[]
  liveRuns: readonly string[]
  openCursors: readonly string[]
  machine: string
  session: string | null
  now: number
  branch: { name: string; state: 'present' | 'absent' | 'unreadable' } | null
  disposed: boolean
  taskCategory: StatusCategory | 'unreadable'
}

export type ChangeCloseDecision =
  | { kind: 'keep'; reason: string }
  | { kind: 'close'; outcome: LifecycleCloseOutcome; reason: string }

const keep = (reason: string): ChangeCloseDecision => ({ kind: 'keep', reason })
const close = (outcome: LifecycleCloseOutcome, reason: string): ChangeCloseDecision => ({
  kind: 'close',
  outcome,
  reason,
})

function openPinnedFlowStep(facts: ChangeCloseFacts) {
  if (!isPinnedFlow(facts.change)) return
  return facts.flowAttempts.find(
    ({ step, status }) => step != null && (status === 'running' || status === 'waiting'),
  )
}

function finishedEvidence(facts: ChangeCloseFacts): ChangeCloseDecision {
  if (facts.attempts.get('close')?.status === 'done') return close('done', 'close stage is done')
  if (facts.attempts.get('land')?.status === 'done') {
    const open = openPinnedFlowStep(facts)
    if (open) return keep(`a step is ${open.status}`)
    for (const stage of ['release', 'update', 'close'] as const) {
      const attempt = facts.attempts.get(stage)
      if (attempt && attempt.status !== 'done') return keep(`${stage} stage is ${attempt.status}`)
    }
    return close('done', 'work has landed')
  }
  if (facts.disposed) return close('abandoned', 'branch disposal is recorded')
  if (facts.taskCategory === 'done') return close('done', 'task is done')
  if (facts.taskCategory === 'dropped') return close('abandoned', 'task was dropped')
  return keep(
    facts.taskCategory === 'unreadable' ? 'task status is unreadable' : 'no finish evidence',
  )
}

export function decideChangeClose(
  facts: ChangeCloseFacts,
  flowLease: LifecycleChangeRecord = facts.change,
): ChangeCloseDecision {
  const { change, resources, liveRuns, openCursors, machine, session, now, branch } = facts
  if (change.outcome !== null) return keep(`already closed as ${change.outcome}`)
  const left = resources.filter((row) => row.observed !== 'absent' || row.observedAt === null)
  if (left.length)
    return keep(
      left
        .map(
          (row) =>
            `${row.kind} ${row.path ?? row.name ?? row.branch ?? row.id} has no confirmed absence`,
        )
        .join(', '),
    )
  if (liveRuns.length) return keep(`live run ${liveRuns.join(', ')}`)
  if (openCursors.length) return keep(`open cursor ${openCursors.join(', ')}`)
  if (foreignChangeLeaseHeld(change, session, now))
    return keep(`live lease held by session ${change.ownerSession}`)
  const tree = resources.find((row) => row.kind === 'tree')
  if (tree && tree.machine !== machine) return keep(`tree belongs to machine ${tree.machine}`)
  if (branch?.state === 'present') return keep(`branch ${branch.name} still exists`)
  if (branch?.state === 'unreadable') return keep(`branch ${branch.name} could not be read`)
  if (change.taskKey === null) return tasklessFlowFinish(facts.flowAttempts, flowLease, now)
  const decision = finishedEvidence(facts)
  if (
    decision.kind === 'close' ||
    decision.reason !== 'no finish evidence' ||
    !isPinnedFlow(change)
  )
    return decision
  const flow = tasklessFlowFinish(facts.flowAttempts, flowLease, now, true)
  return flow.kind === 'close' ? flow : decision
}
