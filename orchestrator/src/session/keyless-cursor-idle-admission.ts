// concern: keyless cursor idle admission
/** Refuses new work while a harness session owns an unattended keyless cursor. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { classifyCaller, resolveCallerIdentity } from '../caller-classification.ts'
import { db } from '../database/db.ts'
import { openSessionTrialWorkflows } from '../workflow/current-flow.ts'
import { workflowCursorReference } from '../workflow/workflow-cursor-format.ts'
import { idleKeylessCursor } from './keyless-cursor-idle.ts'

export type IdleAdmissionCursor = {
  number: number
  project: string
  workflow: string
  key: string
  updatedAt: string
  questionNumber: number | null
  flow?: true
}

export type KeylessCursorIdleAdmission =
  | { kind: 'allow' }
  | { kind: 'refuse'; message: string; cursor: number }

export function decideKeylessCursorIdleAdmission(input: {
  action: 'run start' | 'workflow compose' | 'task new'
  now: number
  cursors: readonly IdleAdmissionCursor[]
}): KeylessCursorIdleAdmission {
  const idle = input.cursors
    .map((cursor) => ({ cursor, idle: idleKeylessCursor(cursor, input.now) }))
    .filter(
      (item): item is { cursor: IdleAdmissionCursor; idle: NonNullable<typeof item.idle> } =>
        item.idle !== null,
    )
    .sort(
      (left, right) => right.idle.ms - left.idle.ms || left.cursor.number - right.cursor.number,
    )[0]
  if (!idle) return { kind: 'allow' }
  const reference = workflowCursorReference(idle.cursor.number, idle.cursor.project).cli
  const { flow } = idle.cursor
  const next = `continue it with ${PLATFORM_SLUG} workflow next${reference}`
  const abandon = `release it with ${PLATFORM_SLUG} workflow abandon${reference}`
  const options = flow
    ? `${next} or ${abandon}`
    : `${next}, park it with ${PLATFORM_SLUG} workflow await${reference}, or ${abandon}`
  return {
    kind: 'refuse',
    cursor: idle.cursor.number,
    message:
      `refusing ${PLATFORM_SLUG} ${input.action}: keyless ${idle.cursor.workflow} ${flow ? 'flow' : 'cursor'} ` +
      `${idle.cursor.number} is ${idle.idle.label}; ${options}`,
  }
}

export async function checkKeylessCursorIdleAdmission(
  action: 'run start' | 'workflow compose' | 'task new',
  input: { now?: number; env?: Record<string, string | undefined> } = {},
): Promise<KeylessCursorIdleAdmission> {
  const caller = classifyCaller(input.env ?? process.env)
  if (caller.kind !== 'harness') return { kind: 'allow' }
  const identity = resolveCallerIdentity(caller, null)
  if (identity.kind !== 'identity') return { kind: 'allow' }
  const rows = await openSessionTrialWorkflows(db(), identity.session)
  return decideKeylessCursorIdleAdmission({
    action,
    now: input.now ?? Date.now(),
    cursors: rows.map((row) => ({
      number: row.number,
      flow: row.flow,
      project: row.project,
      workflow: row.workflow_slug,
      key: row.workflow_key,
      updatedAt: row.updated_at,
      questionNumber: row.question_number,
    })),
  })
}

export async function assertKeylessCursorIdleAdmission(
  action: 'run start' | 'workflow compose' | 'task new',
  input: { now?: number; env?: Record<string, string | undefined> } = {},
): Promise<void> {
  const decision = await checkKeylessCursorIdleAdmission(action, input)
  if (decision.kind === 'refuse') throw new Error(decision.message)
}
