// concern: cursor tree adapter
/** Resolves workflow and worktree ownership facts for continuation commands. */

import { markedWorktreeAttribution } from '../resources/ref-guard.ts'
import { workflowCursorWorktreeByRecordId } from '../workflow/workflow-cursor-worktrees.ts'

export const cursorTreeAttribution = markedWorktreeAttribution

export async function cursorWorktreeForBinding(
  binding: { cursorRecordId: string } | undefined,
): Promise<string | null> {
  return workflowCursorWorktreeByRecordId(binding?.cursorRecordId)
}
