// concern: legacy cursor writes within a plan conversion
import type { LifecycleConversion } from './record-lifecycle-conversion-input.ts'
import { one, rows } from './record-lifecycle-move-sql.ts'
import { TASK_FLOW_CLOSED_STAGE_STATES_SQL } from './record-task-flow-contract.ts'

export function* planForConversion(input: LifecycleConversion, sqlite: boolean, spaceId: string) {
  const stage = sqlite ? 'workflow_cursor' : 'task_flow_stage'
  const columns = sqlite
    ? 'session_id, number, args AS arguments, ordinal, last_advanced_machine_id AS machine'
    : 'session_id, number, arguments, active_ordinal AS ordinal, last_advanced_machine_id AS machine'
  // Every writer of these two tables locks task_flow before its stage.
  if (!sqlite && input.apply)
    yield* rows(
      'SELECT id FROM task_flow WHERE open_stage_record_id=? AND space_id=? FOR UPDATE',
      input.cursorId,
      spaceId,
    )
  return yield* one(
    `SELECT ${columns} FROM ${stage}
     WHERE ${sqlite ? 'record_id=? AND project_record_id=?' : 'id=? AND project_id=? AND space_id=?'}
       AND ${sqlite ? 'workflow_slug=? AND step_slug' : 'workflow=? AND active_slug'}='start'
       AND workflow_key=? AND revision=? AND state NOT IN (${TASK_FLOW_CLOSED_STAGE_STATES_SQL})
       AND ${sqlite ? 'ordinal' : 'active_ordinal'}=total_steps-1${sqlite || !input.apply ? '' : ' FOR UPDATE'}`,
    input.cursorId,
    input.projectId,
    ...(sqlite ? [] : [spaceId]),
    input.workflow,
    input.cursorTaskKey,
    input.revision,
  )
}

export function* closeConvertedPlan(
  input: LifecycleConversion,
  sqlite: boolean,
  at: string,
  ordinal: number,
  reason?: string,
) {
  const stage = sqlite ? 'workflow_cursor' : 'task_flow_stage'
  const id = sqlite ? 'record_id' : 'id'
  const trail = sqlite ? 'closed' : 'closed_step_notes'
  const append = sqlite
    ? `json_insert(${trail}, '$[#]', json(?))`
    : `${trail} || jsonb_build_array(?::jsonb)`
  yield* rows(
    `UPDATE ${stage} SET state=?, updated_at=?, revision=revision+1
       ${reason ? `, ${trail}=${append}` : ''}
     WHERE ${id}=?`,
    reason ? 'abandoned' : 'done',
    at,
    ...(reason
      ? [JSON.stringify({ n: ordinal + 1, slug: 'start', note: `abandoned: ${reason}`, at })]
      : []),
    input.cursorId,
  )
  yield* rows(
    `UPDATE task_flow SET ${sqlite ? 'open_stage_cursor_record_id' : 'open_stage_record_id'}=NULL,
      updated_at=?, revision=revision+1
     WHERE ${sqlite ? 'open_stage_cursor_record_id' : 'open_stage_record_id'}=?`,
    at,
    input.cursorId,
  )
}
