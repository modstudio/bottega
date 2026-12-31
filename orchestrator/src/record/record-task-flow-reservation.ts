// concern: task workflow exclusivity across the cursor and lifecycle stores

import type { SQL } from 'bun'
import { LifecycleMoveRefusal, lifecycleRefusal as refusal } from './record-lifecycle-refusal.ts'
import { TASK_FLOW_OPEN_STAGE_STATES_SQL } from './record-task-flow-contract.ts'

/** A cursor keeps its key as typed, so one task is matched in each spelling. */
export async function lockTaskWorkflow(tx: SQL, projectId: string, taskKey: string) {
  const key = JSON.stringify(['lifecycle-round', projectId, taskKey.toUpperCase()])
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`
}

export async function openTaskFlowNumber(tx: SQL, projectId: string, taskKey: string) {
  const [row] = await tx`
    SELECT number FROM lifecycle_change WHERE project_id=${projectId}::uuid
      AND task_key IN (${taskKey},${taskKey.toUpperCase()},${taskKey.toLowerCase()}) AND number IS NOT NULL AND outcome IS NULL
  `
  return row ? Number(row.number) : null
}

export async function refuseHostedCursor(tx: SQL, projectId: string, taskKey: string) {
  const [row] = await tx`
    SELECT number FROM task_flow_stage WHERE project_id=${projectId}::uuid
      AND workflow_key IN (${taskKey},${taskKey.toUpperCase()},${taskKey.toLowerCase()}) AND state IN (${tx.unsafe(TASK_FLOW_OPEN_STAGE_STATES_SQL)})
    LIMIT 1
  `
  if (row) throw new LifecycleMoveRefusal(refusal.taskHasCursor(taskKey, Number(row.number)))
}

export async function reserveHostedCursor(tx: SQL, projectId: string, taskKey: string) {
  await lockTaskWorkflow(tx, projectId, taskKey)
  const number = await openTaskFlowNumber(tx, projectId, taskKey)
  if (number !== null) throw new LifecycleMoveRefusal(refusal.taskHasFlow(taskKey, number))
}
