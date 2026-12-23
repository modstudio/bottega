// concern: workflows
/** Owns CLI-shaped reads for workflow text attachments. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { showWorkflowText, workflowTextAttachmentToken } from './workflow-text.ts'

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
  print(shown, workflowTextShowLine(shown))
}
