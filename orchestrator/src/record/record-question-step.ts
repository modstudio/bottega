// concern: hosted-question-step
/** Binds hosted workflow questions to the step where they were first asked. */

import type { SQL } from 'bun'
import { sql as drizzleSql } from 'drizzle-orm'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { question as questionRecord } from '../../../shared/record/schema-question.ts'
import { RecordQuestionError } from './record-question-contract.ts'
import { questionValues } from './record-question-values.ts'
import { FLOW_STEP_STATE_SQL, isOpenStageState } from './record-task-flow-contract.ts'

/** A rewrite keeps the step a question was first asked on; only an unbound row takes the new one. */
export const QUESTION_STEP_CONFLICT_SET = {
  workflowStepOrdinal: drizzleSql`COALESCE(${questionRecord.workflowStepOrdinal}, excluded.workflow_step_ordinal)`,
  workflowStepSlug: drizzleSql`COALESCE(${questionRecord.workflowStepSlug}, excluded.workflow_step_slug)`,
}

export const RECORD_QUESTION_STEP_COLUMNS =
  'COALESCE(q.workflow_step_ordinal,stage.active_ordinal + 1) workflow_step_ordinal,COALESCE(q.workflow_step_slug,stage.active_slug) workflow_step_slug'

/** The inbox ordinal is zero-based like the local cursor's, so the stored one-based step is shifted back. */
export const RECORD_QUESTION_INBOX_STEP_COLUMNS =
  'COALESCE(q.workflow_step_ordinal - 1,stage.active_ordinal) ordinal,COALESCE(q.workflow_step_slug,stage.active_slug) step_slug'

/**
 * A question can name either a legacy cursor or a pinned lifecycle flow. A join passes the id into
 * each arm, because Postgres otherwise builds every cursor and flow to find one.
 */
export const recordQuestionWorkflow = (id?: string) => `(
  SELECT id,number,project_id,workflow,mode,session_id,state,arguments::text arguments,
    active_ordinal,active_slug,updated_at,workflow_key,catalogue_version_id,0 is_flow
  FROM task_flow_stage${id ? ` WHERE id=${id}` : ''}
  UNION ALL
  SELECT flow.id,flow.number,flow.project_id,workflow.slug,flow.mode,flow.owner_session,
    ${FLOW_STEP_STATE_SQL},
    flow.arguments::text,NULL,attempt.step,attempt.updated_at,COALESCE(flow.task_key,''),
    flow.catalogue_version_id,1
  FROM lifecycle_change flow
  JOIN workflow_version version ON version.id=flow.workflow_version_id AND version.space_id=flow.space_id
  JOIN workflow ON workflow.id=version.workflow_id AND workflow.space_id=flow.space_id
  JOIN LATERAL (
    SELECT step,status,updated_at FROM lifecycle_stage_attempt
    WHERE change_id=flow.id AND space_id=flow.space_id AND step IS NOT NULL
    ORDER BY (status IN ('running','waiting')) DESC,
      CASE WHEN status IN ('running','waiting') THEN created_at END,
      CASE WHEN status IN ('running','waiting') THEN id END,
      created_at DESC,id DESC LIMIT 1
  ) attempt ON true
  WHERE ${id ? `flow.id=${id} AND ` : ''}flow.number IS NOT NULL AND flow.catalogue_version_id IS NOT NULL
)`

export async function questionValuesForWrite(
  tx: SQL,
  payload: Record<string, unknown>,
  projectId: string | null,
  workflowTaskId: string | null,
  workflowCursorRecordId: string | null,
  requireWorkflowStep = false,
) {
  const workflowStep = workflowCursorRecordId
    ? (
        (await tx.unsafe(
          `SELECT active_ordinal,active_slug,state,is_flow
           FROM ${recordQuestionWorkflow('$1::uuid')} stage`,
          [workflowCursorRecordId],
        )) as Array<{
          active_ordinal: number | null
          active_slug: string
          state: string
          is_flow: number
        }>
      )[0]
    : undefined
  if (workflowCursorRecordId && requireWorkflowStep && !workflowStep)
    throw new RecordQuestionError(
      `workflow cursor ${workflowCursorRecordId} is absent from the question's destination space; ask through the cursor's project with \`${PLATFORM_SLUG} workflow await\` so the question is written to the space that holds the cursor`,
      409,
    )
  const flowStep = payload.flowStep as { ordinal: number; slug: string } | undefined
  if (
    workflowStep?.is_flow &&
    requireWorkflowStep &&
    (!flowStep ||
      flowStep.slug !== workflowStep.active_slug ||
      !isOpenStageState(workflowStep.state))
  )
    throw new RecordQuestionError(
      'the question must name the flow’s open step; rerun workflow await',
      409,
    )
  return {
    ...questionValues(payload, projectId, workflowTaskId),
    workflowStepOrdinal: workflowStep?.is_flow
      ? (flowStep?.ordinal ?? null)
      : workflowStep
        ? Number(workflowStep.active_ordinal) + 1
        : null,
    workflowStepSlug: workflowStep?.active_slug ?? null,
  }
}
