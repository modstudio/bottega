// concern: workflows
/** Selects, validates and closes a workflow cursor. */

import type { Database } from 'bun:sqlite'
import { db } from '../database/db.ts'
import { clearSessionPrompt } from '../session/session-prompt-marker.ts'
import type { LiveCursorAutonomy } from './autonomy.ts'
import { isFlowCursor, refuseUnsupportedFlow } from './flow-cursor-row.ts'
import { abandonSelectedWorkflowCursorForClose, nextWorkflowStep } from './workflow-cursor.ts'
import { cursorName } from './workflow-cursor-format.ts'
import {
  refuseMissingAbandonReason,
  refuseMissingCloseNote,
  refuseTerminalCursor,
} from './workflow-cursor-result.ts'
import {
  readThroughWorkflowCursorContext,
  refuseForeignCursorAbandon,
  type SelectableCursorRow,
  selectWorkflowCursorForClose,
  type WorkflowCursorContext,
} from './workflow-cursor-selection.ts'
import type { WorkflowEvidenceInput } from './workflow-evidence-input.ts'
import type { FloorEvidencePorts } from './workflow-floor-evidence.ts'
import type { WorkflowLifecycleAttemptPorts } from './workflow-lifecycle-attempt.ts'
import { productionWorkflowLifecycleAttemptPorts } from './workflow-lifecycle-attempt-ports.ts'
import {
  assertWorkflowSelfRulingProse,
  type WorkflowSelfRulingInput,
} from './workflow-self-ruling-mutation.ts'
import type { StageExitPorts } from './workflow-stage-exit-ports.ts'
import { productionWorkflowStageExitPorts } from './workflow-stage-exit-ports.ts'

type CloseTarget = {
  project?: string
  workflow?: string
  mode?: string
  key?: string
  cursor?: number
  args: Record<string, string>
  context: WorkflowCursorContext
}

export type WorkflowCursorCloseInput =
  | (CloseTarget & {
      action: 'next'
      note?: string
      evidence?: WorkflowEvidenceInput
      floorPorts?: FloorEvidencePorts
      lifecycleAttemptPorts?: WorkflowLifecycleAttemptPorts
      stageExitPorts?: StageExitPorts
      selfRuling?: WorkflowSelfRulingInput
      outcome?: string
      live?: LiveCursorAutonomy
    })
  | (CloseTarget & {
      action: 'abandon'
      reason?: string
      ownerSession?: string
      surface: 'cli' | 'mcp'
    })

/** Owns validation and the transactional close; attached text stays in the workflow record. */
export async function closeCursor(
  input: WorkflowCursorCloseInput,
  database: Database = db(),
): Promise<string> {
  return (await closeCursorResult(input, database)).text
}

export type WorkflowCursorCloseResult = {
  text: string
  selfRulingQuestionNumber?: number
  cursorNumber: number
  cursorRecordId: string
  workflowKey: string | null
  finished: boolean
  stepSlug?: string
  stepTitle?: string
}

/** Closes a cursor while retaining the question identity created by a self-ruling. */
export async function closeCursorResult(
  input: WorkflowCursorCloseInput,
  database: Database = db(),
): Promise<WorkflowCursorCloseResult> {
  if (input.action === 'next') await assertWorkflowSelfRulingProse(input.selfRuling)
  const row = (await selectWorkflowCursorForClose(
    {
      project: input.project,
      workflow: input.workflow,
      mode: input.mode,
      key: input.key,
    },
    input.cursor,
    input.context.session,
    database,
    input.context.taskRecordId,
    input.context.taskStatusCategory,
    input.context.taskFlowClient,
    input.context.workflowKey,
  )) as SelectableCursorRow | null
  if (!row)
    throw new Error(
      `${cursorName(input.workflow ?? 'workflow', input.mode ?? 'default', input.key ?? '')} has no cursor; compose the workflow first`,
    )
  refuseUnsupportedFlow(row, input.action, { args: input.args })
  if (input.action === 'abandon' && !isFlowCursor(row))
    refuseForeignCursorAbandon(row, input.context.session, input.ownerSession, input.surface)
  refuseTerminalCursor(row)
  if (input.action === 'next') refuseMissingCloseNote(input.note, row.ordinal + 1, row.step_slug)
  else refuseMissingAbandonReason(input.reason)
  await readThroughWorkflowCursorContext(row.project, input.context, database)

  if (input.action === 'next') {
    const { closedStep: _closedStep, ...result } = await nextWorkflowStep(
      row,
      row.project,
      input.args,
      input.note!.trim(),
      input.context,
      database,
      input.evidence,
      input.floorPorts,
      input.selfRuling,
      input.outcome,
      input.live,
      undefined,
      input.stageExitPorts ?? productionWorkflowStageExitPorts(row.project, database),
      input.lifecycleAttemptPorts ?? productionWorkflowLifecycleAttemptPorts(row.project, database),
    )
    if (result.finished && !isFlowCursor(row)) clearSessionPrompt(row.session_id)
    return result
  }
  const text = await abandonSelectedWorkflowCursorForClose(
    row,
    input.reason!.trim(),
    input.context,
    database,
    input.args,
  )
  if (!isFlowCursor(row)) clearSessionPrompt(row.session_id)
  return {
    text,
    cursorNumber: row.id,
    cursorRecordId: row.record_id,
    workflowKey: row.workflow_key || null,
    finished: row.state === 'done',
    stepSlug: row.step_slug,
    stepTitle: undefined,
  }
}
