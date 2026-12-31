// concern: session close-out cursors
/** Releases idle explores and reports every session cursor that still needs a successor. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { changeLabel } from '../lifecycle/change-label.ts'
import {
  isKeylessExplore,
  type TaskFlowOpenSessionStageRow as OpenCursor,
} from '../workflow/task-flow-store.ts'
import { writeFinishingWorkflowAdvance } from '../workflow/workflow-cursor.ts'
import { workflowCursorReference } from '../workflow/workflow-cursor-format.ts'
import { closeExploreForLifecycle } from '../workflow/workflow-explore-lifecycle-close.ts'
import { classifySessionCursor } from './session-close-out-decision.ts'
import type { SessionErrorLine, SessionProcessLine } from './session-close-out-report.ts'

function reportRemainingCursor(
  cursor: OpenCursor,
  ownerSession: string | null,
  report: { parked: string[]; process: SessionProcessLine[] },
): void {
  const disposition = classifySessionCursor({
    state: cursor.state,
    hasOpenQuestion: cursor.open_question_record_id !== null,
  })
  if (disposition === 'parked') {
    report.parked.push(
      `workflow cursor ${cursor.number}: awaiting recorded question ${cursor.open_question_record_id}`,
    )
    return
  }
  const reference = workflowCursorReference(cursor.number, cursor.project).cli
  const next = `${PLATFORM_SLUG} workflow next ${cursor.workflow_slug}${reference}`
  const owner = ownerSession ? ` --owner-session ${ownerSession}` : ''
  const abandon = `${PLATFORM_SLUG} workflow abandon ${cursor.workflow_slug}${reference} --reason "<why>"${owner}`
  report.process.push({
    item: `workflow cursor ${cursor.number}`,
    reason: `cursor is ${cursor.state}`,
    evidence: cursor.record_id,
    remedy: `${next}, or ${abandon}`,
  })
}

function reportHeldTasklessFlow(cursor: OpenCursor, process: SessionProcessLine[]): boolean {
  if (!cursor.listed_flow || cursor.workflow_key) return false
  process.push({
    item: changeLabel(cursor.listed_flow.change),
    reason: 'open flow without a task is held',
    evidence: cursor.record_id,
    remedy: `${PLATFORM_SLUG} change show ${cursor.record_id}`,
  })
  return true
}

type CursorRelease = {
  session: string
  dryRun: boolean
  cursors: readonly OpenCursor[]
  database: Database
  report: {
    mechanical: string[]
    parked: string[]
    process: SessionProcessLine[]
    errors: SessionErrorLine[]
  }
}
async function finishIdleExplore(input: CursorRelease, cursor: OpenCursor): Promise<boolean> {
  if (!isKeylessExplore(cursor) || cursor.open_question_record_id) return false
  const label = `workflow cursor ${cursor.number} (explore) as answered`
  if (input.dryRun) {
    input.report.mechanical.push(`would close ${label}`)
    return true
  }
  try {
    await closeExploreForLifecycle(
      cursor.record_id,
      'answered',
      input.database,
      writeFinishingWorkflowAdvance,
    )
    input.report.mechanical.push(`closed ${label}`)
    return true
  } catch (cause) {
    input.report.errors.push({
      item: `workflow cursor ${cursor.number}`,
      detail: cause instanceof Error ? cause.message : String(cause),
      retry: `${PLATFORM_SLUG} session close-out --session ${input.session}`,
    })
  }
  return false
}

export async function releaseSessionCursors(input: CursorRelease): Promise<void> {
  for (const cursor of input.cursors) {
    if (reportHeldTasklessFlow(cursor, input.report.process)) continue
    if (await finishIdleExplore(input, cursor)) continue
    reportRemainingCursor(cursor, input.session, input.report)
  }
}
