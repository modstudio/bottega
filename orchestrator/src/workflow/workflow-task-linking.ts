// concern: workflows
/** Owns project-scoped linking of a workflow label to its durable task identity. */

import type { Database } from 'bun:sqlite'
import { writableDb, writeTransaction } from '../database/db.ts'
import { machineId } from '../record/machine-identity.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import {
  taskFlowWriteTarget,
  writeHostedTaskFlow,
} from '../record/record-task-flow-write-client.ts'
import type {
  TaskFlowAdoptResult,
  TaskFlowIntentInput,
} from '../record/record-task-flow-write-contract.ts'
import { taskFlowRequestId } from '../record/record-task-flow-write-contract.ts'
import { linkWorkflowQuestionsTaskReference } from '../run/question-mutation.ts'
import { decideLinkableStages } from './task-flow-decision.ts'
import { taskFlowLocalStore, taskFlowReadStore } from './task-flow-store.ts'
import { cursorName } from './workflow-cursor-format.ts'
import {
  findWorkflowCursor,
  readThroughWorkflowCursorContext,
  resolveWorkflowCursorMode,
  type SelectableCursorRow,
  type WorkflowCursorContext,
} from './workflow-cursor-selection.ts'
import { decideCursorStart } from './workflow-cursor-transition.ts'

export async function linkWorkflowTaskLabel(
  database: Database,
  input: { project: string; workflowKey: string; taskRecordId: string },
  client?: RecordTaskFlowClient,
): Promise<{ workflow_cursor: number; question: number }> {
  const reads = taskFlowReadStore(database, client)
  const unlinked = await reads.stagesNeedingTaskLink(input.project, input.workflowKey)
  // Attribution never fails the command: a would-be second open stage stays unlinked.
  const flow = unlinked.length ? await reads.flowProjectionForTask(input.taskRecordId) : null
  const rows = decideLinkableStages(unlinked, flow?.open_stage_cursor_record_id ?? null)
  const hosted = [] as Array<{
    row: (typeof rows)[number]
    payload: TaskFlowIntentInput<'adopt'>
    result: TaskFlowAdoptResult | null
  }>
  const target = taskFlowWriteTarget(input.project, database)
  for (const row of rows) {
    const payload = {
      requestId: taskFlowRequestId('adopt', [row.record_id, String(row.revision)]),
      stage: { id: row.record_id, expectedRevision: row.revision },
      taskId: input.taskRecordId,
      updatedMachineId: machineId(),
      updatedAt: row.updated_at,
    }
    const result = await writeHostedTaskFlow('adopt', payload, target, client)
    hosted.push({ row, payload, result })
  }
  const store = taskFlowLocalStore(database)
  const linkedCursors = writeTransaction(() => {
    for (const row of hosted) {
      store.write('adopt', row.payload, row.result)
    }
    return hosted.length
  }, database)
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
  await readThroughWorkflowCursorContext(project, context, database)
  await linkResolvedWorkflowTask(project, context, database)
  return mode
}
