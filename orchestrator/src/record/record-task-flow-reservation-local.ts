// concern: SQLite task workflow exclusivity inside a write transaction
import type { Database } from 'bun:sqlite'
import { recordApiError } from './record-api-client-error.ts'
import { type LifecycleRefusal, lifecycleRefusal as refusal } from './record-lifecycle-refusal.ts'
import { TASK_FLOW_OPEN_STAGE_STATES_SQL } from './record-task-flow-contract.ts'

function refuse([body, status]: LifecycleRefusal): never {
  throw recordApiError(body, status)
}

export function refuseLocalCursor(d: Database, projectId: string, taskKey: string) {
  const row = d
    .query<{ number: number }, string[]>(`
    SELECT number FROM workflow_cursor WHERE project_record_id=?
      AND upper(workflow_key)=upper(?) AND state IN (${TASK_FLOW_OPEN_STAGE_STATES_SQL}) LIMIT 1
  `)
    .get(projectId, taskKey)
  if (row) refuse(refusal.taskHasCursor(taskKey, row.number))
}

export function refuseLocalFlow(d: Database, projectId: string, taskKey: string) {
  const row = d
    .query<{ number: number }, string[]>(`
    SELECT number FROM lifecycle_change WHERE project_id=?
      AND upper(task_key)=upper(?) AND number IS NOT NULL AND outcome IS NULL LIMIT 1
  `)
    .get(projectId, taskKey)
  if (row) refuse(refusal.taskHasFlow(taskKey, row.number))
}
