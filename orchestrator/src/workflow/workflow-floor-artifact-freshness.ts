// concern: workflows
/** Checks recorded evidence against its applicable workflow time boundary. */

import { createdAfterStepActivation } from './workflow-cursor-trail.ts'

export function workflowEvidenceIsFresh(
  writtenAt: string | null | undefined,
  baseTime: string | undefined,
): boolean {
  return (
    baseTime === undefined || Boolean(writtenAt && createdAfterStepActivation(writtenAt, baseTime))
  )
}

export type MutableArtifactKind =
  | 'command'
  | 'gate'
  | 'review read'
  | 'review'
  | 'run'
  | 'ruling'
  | 'doc'
  | 'task'
  | 'task comment'
  | 'task document'
  | 'note'
  | 'attached text'

function mutableArtifactFreshnessRefusal(
  kind: MutableArtifactKind,
  writtenAt: string | null | undefined,
  stepActivatedAt: string,
  remedy?: string,
): string | null {
  if (workflowEvidenceIsFresh(writtenAt, stepActivatedAt)) return null
  return `${kind} record time is ${writtenAt ?? 'unavailable'}, before step activation ${stepActivatedAt}; ${remedy ?? `write or change the ${kind} record during this step, then cite it`}`
}

export function requireMutableArtifactFreshness(
  kind: MutableArtifactKind,
  writtenAt: string | null | undefined,
  stepActivatedAt: string,
  remedy?: string,
): void {
  const refusal = mutableArtifactFreshnessRefusal(kind, writtenAt, stepActivatedAt, remedy)
  if (refusal) throw new Error(refusal)
}

type TimedArtifactKind = { kind: MutableArtifactKind; untimed: string }

const TASK_FRESHNESS: TimedArtifactKind = {
  kind: 'task',
  untimed: 'the tracker returns no task update time',
}

const TASK_COMMENT_FRESHNESS: TimedArtifactKind = {
  kind: 'task comment',
  untimed: 'the tracker returns no comment time',
}

/** Refuses a stale artifact; returns why an artifact cannot be dated, or null when it is fresh. */
function untimedArtifactReason(
  config: TimedArtifactKind,
  writtenAt: string | null | undefined,
  stepActivatedAt: string,
  remedy?: string,
): string | null {
  if (writtenAt) requireMutableArtifactFreshness(config.kind, writtenAt, stepActivatedAt, remedy)
  return writtenAt ? null : config.untimed
}

export const TIMED_FRESHNESS = {
  task: TASK_FRESHNESS,
  taskComment: TASK_COMMENT_FRESHNESS,
  untimedReason: untimedArtifactReason,
}

export function requireAttachedTextFreshness(
  attachment: { writtenAt?: string } | null,
  stepActivatedAt: string,
): void {
  if (attachment)
    requireMutableArtifactFreshness('attached text', attachment.writtenAt, stepActivatedAt)
}

export function returnedEvidenceRefusal(
  kind: MutableArtifactKind,
  writtenAt: string | null | undefined,
  returnedAt: string | undefined,
  remedy: string,
): string | null {
  if (workflowEvidenceIsFresh(writtenAt, returnedAt)) return null
  return `${kind} record time is ${writtenAt ?? 'unavailable'}, before the return at ${returnedAt}; ${remedy}`
}

export function requireReturnedStepFreshness(
  kind: MutableArtifactKind,
  writtenAt: string | null | undefined,
  returnedAt: string | undefined,
  remedy: string,
): void {
  const refusal = returnedEvidenceRefusal(kind, writtenAt, returnedAt, remedy)
  if (refusal) throw new Error(refusal)
}
