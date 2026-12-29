// concern: workflows
/** Owns CLI-shaped reads for workflow text attachments. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { requestedSpace } from '../../../shared/command-space.ts'
import { db } from '../database/db.ts'
import { checkCommandProjectSpace } from '../record/record-command-space.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import {
  showWorkflowText,
  workflowTextAttachmentId,
  workflowTextAttachmentToken,
} from './workflow-text.ts'

type WorkflowTextPrint = (value: unknown, line?: string) => void

export type ShownWorkflowText = Awaited<ReturnType<typeof showWorkflowText>>

export function workflowTextShowLine(shown: ShownWorkflowText): string {
  if (shown.kind === 'live') return shown.body
  return (
    `${PLATFORM_SLUG} task document ${shown.documentReference} preserves ${workflowTextAttachmentToken(shown.id)}; ` +
    `read it with: ${PLATFORM_SLUG} task doc show ${shown.documentReference}`
  )
}

export async function showWorkflowTextCommand(
  argv: string[],
  print: WorkflowTextPrint,
): Promise<void> {
  const shown = await showWorkflowText(argv[3]!)
  if (requestedSpace() !== undefined) {
    const id = workflowTextAttachmentId(argv[3]!)
    const store = taskFlowReadStore(db())
    const row =
      shown.kind === 'live' ? await store.textAttachmentByRecordId(id) : await store.textCopy(id)
    await checkCommandProjectSpace(row ? await store.stageProject(row.cursor_record_id) : null)
  }
  print(shown, workflowTextShowLine(shown))
}
