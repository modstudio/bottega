// concern: workflows
/** Resolves attached text as evidence within the workflow step being closed. */
import type { Database } from 'bun:sqlite'
import type { FlowCursorRow } from './flow-cursor-row.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import { requireAttachedTextFreshness } from './workflow-floor-artifact-freshness.ts'
import { attachedTextReferenceMeetsFloor } from './workflow-text.ts'

export async function resolveAttachedTextArtifact(
  id: string,
  input: {
    cursorId: string
    stepOrdinal: number
    stepSlug: string
    identity: { stepActivatedAt: string }
    flow?: FlowCursorRow
    taskFlowClient?: Parameters<typeof taskFlowReadStore>[1]
  },
  database: Database,
) {
  const store = taskFlowReadStore(database, input.taskFlowClient, input.flow)
  const row = input.flow
    ? (await store.textsForStage(input.cursorId)).find((text) => text.id === id)
    : await store.textAttachmentByRecordId(id)
  const attachment = row
    ? {
        id: row.id,
        cursorId: row.cursor_record_id,
        stepOrdinal: row.step_ordinal,
        stepSlug: row.step_slug,
        body: row.body,
        writtenAt: row.created_at,
      }
    : null
  requireAttachedTextFreshness(attachment, input.identity.stepActivatedAt)
  return {
    ref: 'attached-text',
    exists: attachedTextReferenceMeetsFloor({ ...input, attachment }),
    ...(attachment ? { attachedText: { body: attachment.body } } : {}),
  }
}
