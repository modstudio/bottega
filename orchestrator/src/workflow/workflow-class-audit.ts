// concern: workflows
/** Pure class-audit decision over cursor, promotion, and implement-run facts. */

import { fixesDefect, plansTask, type WorkFlow } from './work-phase.ts'
import {
  CLASS_MEASUREMENT_EVIDENCE,
  CLASS_MEASUREMENT_STEP,
} from './workflow-class-measurement-trail.ts'

type ClassAuditClosedStep = {
  skipped?: unknown
  slug: string
  evidence?: Array<{ flag: string; value: string }>
}
export type ClassAuditCursor = {
  number: number
  recordId: string
  project: string
  workflow: string
  flow?: WorkFlow
  key: string
  taskRecordId: string | null
  createdAt: string
  closed: readonly ClassAuditClosedStep[]
}
export type ClassAuditImplementRun = {
  cursorRecordId: string | null
  taskRecordId: string | null
  startedAt: string
}

const promotionKey = (project: string, key: string) => `${project}\0${key}`

function carriesClassMeasurement(step: ClassAuditClosedStep): boolean {
  if (step.slug !== CLASS_MEASUREMENT_STEP) return false
  const flags = new Set((step.evidence ?? []).map((entry) => entry.flag))
  return Object.values(CLASS_MEASUREMENT_EVIDENCE).every((flag) => flags.has(flag))
}

export function auditUnmeasuredDefectCursors(input: {
  since: string
  cursors: readonly ClassAuditCursor[]
  promoted: ReadonlyArray<{ project: string; key: string }>
  implementRuns: readonly ClassAuditImplementRun[]
}): { count: number; cursors: Array<{ number: number; workflow: string; key: string }> } {
  const promoted = new Set(input.promoted.map((entry) => promotionKey(entry.project, entry.key)))
  const cursors = input.cursors.filter((cursor) => {
    if (cursor.createdAt < input.since) return false
    if (!promoted.has(promotionKey(cursor.project, cursor.key))) return false
    if (cursor.closed.some(carriesClassMeasurement)) return false
    if (
      fixesDefect(cursor) &&
      cursor.closed.some(
        ({ slug, skipped }) => !skipped && (slug === 'build' || slug === 'implement-fix'),
      )
    )
      return true
    if (!plansTask(cursor)) return false
    return input.implementRuns.some(
      (run) =>
        run.cursorRecordId === cursor.recordId ||
        (cursor.taskRecordId !== null &&
          run.taskRecordId === cursor.taskRecordId &&
          run.startedAt >= cursor.createdAt),
    )
  })
  return {
    count: cursors.length,
    cursors: cursors.map(({ number, workflow, key }) => ({ number, workflow, key })),
  }
}
