// concern: workflows
/** Owns the durable cursor trail shape and facts derived from it. */

import type { WorkflowStepWhen } from './workflow-definition.ts'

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
  skipped?: WorkflowStepWhen
  reentered?: { to: string; pass: number }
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

export type CursorTrailEntry = ClosedStep | ArgumentReboundEvent | CursorRepinnedEvent

export const isClosedStep = (entry: CursorTrailEntry): entry is ClosedStep => !('event' in entry)

export function completedWorkflowSummary(name: string, entries: CursorTrailEntry[]): string {
  const closed = entries.filter(isClosedStep)
  const reviews = closed
    .filter((step) => step.review)
    .map((step) => `For your review: ${step.n}. ${step.slug} — ${step.note}`)
  return [`${name} is finished: ${closed.length} steps closed.`, ...reviews].join('\n')
}

export const hasClosedStep = (trail: string): boolean =>
  (JSON.parse(trail) as CursorTrailEntry[]).some(isClosedStep)

export const closedStepsFromTrail = (trail: string): ClosedStep[] =>
  (JSON.parse(trail) as CursorTrailEntry[]).filter(isClosedStep)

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
  if (row.ordinal === 0) return row.created_at
  const preceding = (JSON.parse(row.closed) as CursorTrailEntry[])
    .filter(isClosedStep)
    .findLast((step) => step.n === row.ordinal)
  if (!preceding)
    throw new Error(
      `${cursor} has no activation record for step ${row.ordinal + 1} ${row.step_slug}`,
    )
  return preceding.at
}

export const createdAfterStepActivation = (createdAt: string, stepActivatedAt: string): boolean =>
  createdAt >= stepActivatedAt
