// concern: workflows
/** Owns the durable cursor trail shape and facts derived from it. */

import { type WorkflowStepWhen, workflowStepConditionText } from './workflow-definition.ts'

export type ClosedStep = {
  n: number
  slug: string
  note: string
  at: string
  review?: true
  evidence?: Array<{ flag: string; value: string }>
  deferred?: { id: string; floor: string; reason: string }
  satisfied?: string
  outcome?: string
  skipped?: WorkflowStepWhen | { because: string }
  reentered?: { to: string; pass: number }
}

export function skippedClosedStep(
  slug: string,
  ordinal: number,
  at: string,
  skipped: NonNullable<ClosedStep['skipped']>,
): ClosedStep {
  const reason =
    'because' in skipped ? skipped.because : `only when ${workflowStepConditionText(skipped)}`
  return { n: ordinal + 1, slug, note: `skipped: ${reason}`, at, skipped }
}

export type ArgumentReboundEvent = {
  event: 'argument-rebound'
  name: string
  oldValue: string
  newValue: string
  at: string
}

export type CursorRepinnedEvent = {
  event: 'repinned'
  workflow: { from: number; to: number }
  catalogue: { from: number; to: number }
  reason: string
  callerSession: string
  at: string
}

export type CursorReturnedEvent = {
  event: 'returned'
  from: { n: number; slug: string }
  to: { n: number; slug: string }
  reason: string
  at: string
  callerSession: string
}

export type CursorTrailEntry =
  | ClosedStep
  | ArgumentReboundEvent
  | CursorRepinnedEvent
  | CursorReturnedEvent

export function effectiveClosedSteps(entries: readonly CursorTrailEntry[]): ClosedStep[] {
  let closed: ClosedStep[] = []
  for (const entry of entries) {
    if (isClosedStep(entry)) closed.push(entry)
    else if (entry.event === 'returned') closed = closed.filter(({ n }) => n < entry.to.n)
  }
  return closed
}

export function lastReturnAt(trail: string): string | undefined {
  return (JSON.parse(trail) as CursorTrailEntry[]).findLast(
    (entry): entry is CursorReturnedEvent => 'event' in entry && entry.event === 'returned',
  )?.at
}

export const isClosedStep = (entry: CursorTrailEntry): entry is ClosedStep => !('event' in entry)

export function completedWorkflowSummary(name: string, entries: CursorTrailEntry[]): string {
  const closed = effectiveClosedSteps(entries)
  const reviews = closed
    .filter((step) => step.review)
    .map((step) => `For your review: ${step.n}. ${step.slug} — ${step.note}`)
  return [`${name} is finished: ${closed.length} steps closed.`, ...reviews].join('\n')
}

export const hasClosedStep = (trail: string): boolean => closedStepsFromTrail(trail).length > 0

export const closedStepsFromTrail = (trail: string): ClosedStep[] =>
  effectiveClosedSteps(JSON.parse(trail) as CursorTrailEntry[])

/** Floor input that requires a ruling answered after this step's last re-entry close. */
export function reentryBoundFloorInput(
  requireRuling: boolean,
  closedJson: string,
  slug: string,
): { freshRulingAfter?: string } {
  if (!requireRuling) return {}
  const at = (JSON.parse(closedJson) as CursorTrailEntry[])
    .filter(isClosedStep)
    .findLast((entry) => entry.slug === slug && entry.reentered)?.at
  return { freshRulingAfter: at ?? '' }
}

export function currentStepActivatedAt(
  row: { ordinal: number; created_at: string; closed: string; step_slug: string },
  cursor: string,
): string {
  const returnedAt = lastReturnAt(row.closed)
  const preceding =
    row.ordinal === 0
      ? row.created_at
      : closedStepsFromTrail(row.closed).findLast((step) => step.n === row.ordinal)?.at
  if (returnedAt && (!preceding || returnedAt > preceding)) return returnedAt
  if (!preceding)
    throw new Error(
      `${cursor} has no activation record for step ${row.ordinal + 1} ${row.step_slug}`,
    )
  return preceding
}

export const createdAfterStepActivation = (createdAt: string, stepActivatedAt: string): boolean =>
  createdAt >= stepActivatedAt
