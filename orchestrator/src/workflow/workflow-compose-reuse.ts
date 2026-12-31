// concern: workflow compose cursor reuse
/** Selects or adopts a compose cursor and persists compose-time argument changes. */

import type { Database } from 'bun:sqlite'
import { taskFlowRequestId } from '../record/record-task-flow-write-contract.ts'
import { taskFlowWriteTarget } from '../record/record-task-flow-write-target.ts'
import { saveTaskFlow } from './task-flow-save.ts'
import type { TaskFlowIntentInput } from './task-flow-store-types.ts'
import { resolveCursorArguments } from './workflow-cursor-arguments.ts'
import type { SelectableCursorRow, WorkflowCursorContext } from './workflow-cursor-selection.ts'
import { cursorOwnerAfter } from './workflow-cursor-transition.ts'

export async function reuseWorkflowCursor(
  existing: SelectableCursorRow,
  args: Record<string, string>,
  context: WorkflowCursorContext,
  database: Database,
): Promise<SelectableCursorRow> {
  const resolved = resolveCursorArguments(existing, args, database, true)
  const payload: TaskFlowIntentInput<'stage-update'> = {
    requestId: taskFlowRequestId('stage-update', [existing.record_id, String(existing.revision)]),
    stages: [
      {
        id: existing.record_id,
        expectedRevision: existing.revision,
        values: {
          arguments: resolved.args,
          closedStepNotes: JSON.parse(resolved.closed) as unknown[],
          sessionId: cursorOwnerAfter('compose', existing.session_id, context.session),
          updatedAt: resolved.updatedAt,
        },
      },
    ],
  }
  return saveTaskFlow('stage-update', payload, {
    target: taskFlowWriteTarget(existing.project, database),
    client: context.taskFlowClient,
    database,
    after: (_store, result) => {
      return {
        ...existing,
        args: resolved.encoded,
        closed: resolved.closed,
        session_id: context.session ?? existing.session_id,
        updated_at: resolved.updatedAt,
        revision: result.revisions[existing.record_id]!,
      }
    },
  })
}
