// concern: question-store-sql
/** Pure SQL fragments shared by the question adapters and run callers. */

import { FLOW_STEP_STATE_SQL } from '../record/record-task-flow-contract.ts'

export function questionOpenSql(alias: string): string {
  return `${alias}.answered_at IS NULL AND ${alias}.closed_at IS NULL`
}

export function questionTaskHolderSql(questionAlias: string, runAlias: string): string {
  return (
    `COALESCE(${runAlias}.launch_key,${questionAlias}.workflow_key,` +
    `(SELECT root.launch_key FROM run root WHERE root.record_id=${runAlias}.parent_run_record_id))`
  )
}

/** A question can name either a legacy cursor or a pinned lifecycle flow. */
export const QUESTION_WORKFLOW = `(
  SELECT record_id,number,project,project_record_id,workflow_slug,mode_slug,session_id,state,
    args,ordinal,step_slug,updated_at,workflow_key,task_record_id,catalogue_version_record_id,0 is_flow
  FROM workflow_cursor
  UNION ALL
  SELECT flow.id,flow.number,project.name,flow.project_id,workflow.slug,flow.mode,flow.owner_session,
    ${FLOW_STEP_STATE_SQL},
    flow.arguments,NULL,attempt.step,attempt.updated_at,COALESCE(flow.task_key,''),NULL,
    flow.catalogue_version_id,1
  FROM lifecycle_change flow
  JOIN project ON project.record_id=flow.project_id
  JOIN workflow_version version ON version.record_id=flow.workflow_version_id
  JOIN workflow ON workflow.record_id=version.workflow_record_id
  JOIN lifecycle_stage_attempt attempt ON attempt.id=(
    SELECT id FROM lifecycle_stage_attempt
    WHERE change_id=flow.id AND step IS NOT NULL
    ORDER BY (status IN ('running','waiting')) DESC,
      CASE WHEN status IN ('running','waiting') THEN created_at END,
      CASE WHEN status IN ('running','waiting') THEN id END,
      created_at DESC,id DESC LIMIT 1
  )
  WHERE flow.number IS NOT NULL AND flow.catalogue_version_id IS NOT NULL
)`
