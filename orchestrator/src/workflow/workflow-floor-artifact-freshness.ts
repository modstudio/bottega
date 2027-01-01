// concern: workflows
/** Decides whether mutable recorded evidence changed during the active workflow step. */

import { createdAfterStepActivation } from './workflow-cursor-trail.ts'

export function workflowEvidenceIsFresh(
  writtenAt: string | null | undefined,
  stepActivatedAt: string | undefined,
): boolean {
  return (
    stepActivatedAt === undefined ||
    Boolean(writtenAt && createdAfterStepActivation(writtenAt, stepActivatedAt))
  )
}

export type MutableArtifactKind =
  | 'command'
  | 'gate'
  | 'review read'
  | 'review'
  | 'run'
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

export function requireReturnedStepFreshness(
  identity: { returnedAt?: string; stepActivatedAt: string },
  kind: MutableArtifactKind,
  writtenAt: string | null,
  remedy: string,
): void {
  if (identity.returnedAt)
    requireMutableArtifactFreshness(kind, writtenAt, identity.stepActivatedAt, remedy)
}
