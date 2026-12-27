// concern: workflow change resume
/** Finds and re-owns the one open cursor durably bound to a lifecycle change. */

import type { Database } from 'bun:sqlite'
import { db } from '../database/db.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import { reuseWorkflowCursor } from './workflow-compose-reuse.ts'
import { workflowCursorBoundChange } from './workflow-cursor-change-arguments.ts'
import type { SelectableCursorRow } from './workflow-cursor-selection.ts'
import { cursorComposition } from './workflow-cursor-serve.ts'

export type ResumedWorkflowCursor = {
  cursor: number
  step: string
  lifecycleStage: string | null
}

export async function rebindChangeWorkflowCursor(input: {
  project: string
  changeId: string
  session: string
  database?: Database
  taskFlowClient?: RecordTaskFlowClient
}): Promise<ResumedWorkflowCursor | null> {
  const database = input.database ?? db()
  const matches = (
    await taskFlowReadStore(database, input.taskFlowClient).listOpenStages({
      project: input.project,
    })
  ).filter((row) => workflowCursorBoundChange(row.args) === input.changeId)
  if (matches.length > 1)
    throw new Error(
      `change ${input.changeId} has more than one open workflow cursor; abandon the duplicate cursor and retry`,
    )
  const row = matches[0] as SelectableCursorRow | undefined
  if (!row) return null
  const rebound = await reuseWorkflowCursor(
    row,
    JSON.parse(row.args) as Record<string, string>,
    { session: input.session, taskFlowClient: input.taskFlowClient },
    database,
  )
  const composition = await cursorComposition(rebound, database)
  return {
    cursor: rebound.id,
    step: rebound.step_slug,
    lifecycleStage: composition.steps[rebound.ordinal]?.lifecycle ?? null,
  }
}
