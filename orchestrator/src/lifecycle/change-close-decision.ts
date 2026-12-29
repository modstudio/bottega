// concern: finished change close decision
/** Chooses whether a change can close using observed ownership and recorded finish evidence. */

import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
  LifecycleCloseOutcome,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import type { LifecycleStage } from '../../../shared/lifecycle-stages.ts'
import type { StatusCategory } from '../../../shared/tracker-status-category.ts'

export type ChangeCloseFacts = {
  change: LifecycleChangeRecord
  attempts: ReadonlyMap<LifecycleStage, LifecycleAttemptRecord>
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

export function liveChangeLease(change: LifecycleChangeRecord, now: number): boolean {
  return change.leaseUntil !== null && Date.parse(change.leaseUntil) >= now
}

function finishedEvidence(facts: ChangeCloseFacts): ChangeCloseDecision {
  if (facts.attempts.get('close')?.status === 'done') return close('done', 'close stage is done')
  if (facts.taskCategory === 'done') return close('done', 'task is done')
  if (facts.disposed) return close('abandoned', 'branch disposal is recorded')
  if (facts.taskCategory === 'dropped') return close('abandoned', 'task was dropped')
  return keep(
    facts.taskCategory === 'unreadable' ? 'task status is unreadable' : 'no finish evidence',
  )
}

export function decideChangeClose(facts: ChangeCloseFacts): ChangeCloseDecision {
  const { change, resources, liveRuns, openCursors, machine, session, now, branch } = facts
  if (change.outcome !== null) return keep(`already closed as ${change.outcome}`)
  const left = resources.filter((row) => row.observed !== 'absent' || row.observedAt === null)
  if (left.length)
    return keep(
      left
        .map((row) => `${row.kind} ${row.path ?? row.name ?? row.id} has no confirmed absence`)
        .join(', '),
    )
  if (liveRuns.length) return keep(`live run ${liveRuns.join(', ')}`)
  if (openCursors.length) return keep(`open cursor ${openCursors.join(', ')}`)
  if (change.ownerSession !== session && liveChangeLease(change, now))
    return keep(`live lease held by session ${change.ownerSession}`)
  const tree = resources.find((row) => row.kind === 'tree')
  if (tree && tree.machine !== machine) return keep(`tree belongs to machine ${tree.machine}`)
  if (branch?.state === 'present') return keep(`branch ${branch.name} still exists`)
  if (branch?.state === 'unreadable') return keep(`branch ${branch.name} could not be read`)
  return finishedEvidence(facts)
}
