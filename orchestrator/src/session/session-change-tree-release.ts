// concern: session change-tree release adapter
/** Routes session close-out through the hosted change-tree reconciler. */

import { closeOutRun } from '../close/close-out.ts'
import { releaseChangeTreeByPath } from '../lifecycle/reconciler-adapter.ts'

export const closeOutSessionChangeTree = (runId: string) =>
  closeOutRun(runId, { intent: 'requested', releaseChangeTree: releaseChangeTreeByPath })

export function reportedSessionChangeTreeKeep(result: {
  runId: string
  detail: string
  reportOutcome?: string
}) {
  if (result.reportOutcome !== 'kept') return null
  return {
    kind: 'reported' as const,
    items: [
      {
        item: `run ${result.runId} worktree`,
        reason: result.detail,
        reasonKind: 'safety-hold' as const,
        owner: 'other' as const,
      },
    ],
  }
}
