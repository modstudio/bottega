// concern: workflow change resume
/** Finds and re-owns the one open cursor durably bound to a lifecycle change. */

import type { Database } from 'bun:sqlite'
import { db, nowIso, writeTransaction } from '../database/db.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import {
  taskFlowWriteTarget,
  writeHostedTaskFlow,
} from '../record/record-task-flow-write-client.ts'
import { taskFlowRequestId } from '../record/record-task-flow-write-contract.ts'
import { taskFlowLocalStore, taskFlowReadStore } from './task-flow-store.ts'
import type { TaskFlowIntentInput } from './task-flow-store-types.ts'
import { workflowCursorBoundChange } from './workflow-cursor-change-arguments.ts'
import type { SelectableCursorRow } from './workflow-cursor-selection.ts'
import { cursorComposition } from './workflow-cursor-serve.ts'
import { cursorOwnerAfter } from './workflow-cursor-transition.ts'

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
  const at = nowIso()
  const payload: TaskFlowIntentInput<'stage-update'> = {
    requestId: taskFlowRequestId('stage-update', [
      row.record_id,
      String(row.revision),
      input.session,
    ]),
    stages: [
      {
        id: row.record_id,
        expectedRevision: row.revision,
        values: {
          sessionId: cursorOwnerAfter('resume', row.session_id, input.session),
          updatedAt: at,
        },
      },
    ],
  }
  const hosted = await writeHostedTaskFlow(
    'stage-update',
    payload,
    taskFlowWriteTarget(row.project, database),
    input.taskFlowClient,
  )
  const result = writeTransaction(
    () => taskFlowLocalStore(database).write('stage-update', payload, hosted),
    database,
  )
  const rebound: SelectableCursorRow = {
    ...row,
    session_id: input.session,
    updated_at: at,
    revision: result.revisions[row.record_id]!,
  }
  const composition = await cursorComposition(rebound, database)
  return {
    cursor: rebound.id,
    step: rebound.step_slug,
    lifecycleStage: composition.steps[rebound.ordinal]?.lifecycle ?? null,
  }
}
