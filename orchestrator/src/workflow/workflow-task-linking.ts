// concern: workflows
/** Owns project-scoped linking of a workflow label to its durable task identity. */

import type { Database } from 'bun:sqlite'
import { writableDb } from '../database/db.ts'
import { machineId } from '../record/machine-identity.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import type { TaskFlowIntentInput } from '../record/record-task-flow-write-contract.ts'
import { taskFlowRequestId } from '../record/record-task-flow-write-contract.ts'
import { taskFlowWriteTarget } from '../record/record-task-flow-write-target.ts'
import { linkWorkflowQuestionsTaskReference } from '../run/question-mutation.ts'
import { isFlowCursor } from './flow-cursor-row.ts'
import { decideLinkableStages } from './task-flow-decision.ts'
import { saveTaskFlow } from './task-flow-save.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import type { TaskFlowTaskLinkStageRow } from './task-flow-store-types.ts'
import { cursorName } from './workflow-cursor-format.ts'
import {
  findWorkflowCursor,
  readThroughWorkflowCursorContext,
  resolveWorkflowCursorMode,
  type SelectableCursorRow,
  type WorkflowCursorContext,
} from './workflow-cursor-selection.ts'
import { decideCursorStart } from './workflow-cursor-transition.ts'

/**
 * Splits a key's unlinked stages by whether linking may adopt them. Attribution never fails the
 * command that ran it: a would-be second open stage stays unlinked.
 */
export async function taskLinkStages(
  database: Database,
  input: { project: string; workflowKey: string; taskRecordId: string },
  client?: RecordTaskFlowClient,
): Promise<{ linkable: TaskFlowTaskLinkStageRow[]; unlinkableIds: Set<string> }> {
  const reads = taskFlowReadStore(database, client)
  const unlinked = await reads.stagesNeedingTaskLink(input.project, input.workflowKey)
  const open = unlinked.length ? await reads.openStageForTask(input.taskRecordId) : null
  const linkable = decideLinkableStages(
    unlinked,
    open ? { recordId: open.record_id, state: open.state } : null,
  )
  const linkableIds = new Set(linkable.map((row) => row.record_id))
  return {
    linkable,
    unlinkableIds: new Set(
      unlinked.map((row) => row.record_id).filter((id) => !linkableIds.has(id)),
    ),
  }
}

export async function linkWorkflowTaskLabel(
  database: Database,
  input: { project: string; workflowKey: string; taskRecordId: string },
  client?: RecordTaskFlowClient,
): Promise<{ workflow_cursor: number; question: number }> {
  const { linkable: rows } = await taskLinkStages(database, input, client)
  function* payloads(): Iterable<TaskFlowIntentInput<'adopt'>> {
    for (const row of rows) {
      yield {
        requestId: taskFlowRequestId('adopt', [row.record_id, String(row.revision)]),
        stage: { id: row.record_id, expectedRevision: row.revision },
        taskId: input.taskRecordId,
        updatedMachineId: machineId(),
        updatedAt: row.updated_at,
      }
    }
  }
  const linkedCursors = await saveTaskFlow('adopt', payloads(), {
    target: taskFlowWriteTarget(input.project, database),
    client,
    after: (_store, results) => results.length,
  })
  const linkedQuestions = await linkWorkflowQuestionsTaskReference(input, database)
  const linked = { workflow_cursor: linkedCursors, question: linkedQuestions }
  return linked
}

export async function linkResolvedWorkflowTask(
  project: string,
  context: WorkflowCursorContext,
  database: Database,
): Promise<string | null> {
  const workflowKey = context.workflowKey
  if (!workflowKey) return null
  if (!context.taskRecordId)
    return `workflow task ${workflowKey} in project ${project} is unresolved; file or fix the task in the project's tracker, then rerun`
  await linkWorkflowTaskLabel(
    database,
    { project, workflowKey, taskRecordId: context.taskRecordId },
    context.taskFlowClient,
  )
  return null
}

/** Links after a numbered cursor was selected; a link moves its revision, so the row is read again. */
export async function linkSelectedWorkflowTask<Row>(
  row: Row,
  project: string,
  context: WorkflowCursorContext,
  database: Database,
  reselect: () => Promise<Row>,
): Promise<Row> {
  const { workflowKey, taskRecordId } = context
  if (!workflowKey || !taskRecordId) return row
  const linked = await linkWorkflowTaskLabel(
    database,
    { project, workflowKey, taskRecordId },
    context.taskFlowClient,
  )
  return linked.workflow_cursor > 0 ? reselect() : row
}

export async function withLinkedWorkflowTask<T>(
  project: string,
  context: WorkflowCursorContext,
  database: Database,
  action: () => T | Promise<T>,
): Promise<T> {
  await linkResolvedWorkflowTask(project, context, database)
  return action()
}

/** Resolves a mode after applying the one-key rollout link in the cursor transaction. */
export async function resolveLinkedWorkflowCursorMode(
  slug: string,
  project: string,
  requested: string | undefined,
  args: Record<string, string>,
  context: WorkflowCursorContext,
  caller: string,
  remedy: string,
  database: Database = writableDb(),
  selectedRow?: SelectableCursorRow,
): Promise<string> {
  const mode = await resolveWorkflowCursorMode(
    slug,
    project,
    requested,
    args,
    context,
    caller,
    remedy,
    database,
    selectedRow,
  )
  const local =
    selectedRow ?? (await findWorkflowCursor(project, slug, mode, args, context, database))
  if (local && decideCursorStart(local.state) === 'retire')
    throw new Error(
      `${cursorName(local.workflow_slug, local.mode_slug, local.workflow_key)} is ${local.state}`,
    )
  if (isFlowCursor(local)) return mode
  await readThroughWorkflowCursorContext(project, context, database)
  await linkResolvedWorkflowTask(project, context, database)
  return mode
}
