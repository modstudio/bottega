// concern: workflows
/** Resolves a tracker comment offered as mutable workflow floor evidence. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { ArtifactEvidence } from './workflow-artifact-evidence.ts'
import type { ArtifactRef } from './workflow-artifact-reference.ts'
import { TIMED_FRESHNESS as FRESHNESS } from './workflow-floor-artifact-freshness.ts'
import type { HubTaskRead } from './workflow-floor-task-read.ts'

export function resolveTaskCommentArtifact(
  ref: Extract<ArtifactRef, { kind: 'comment' }>,
  raw: string,
  task: HubTaskRead,
  stepActivatedAt: string,
): ArtifactEvidence {
  if (task.commentsVerifiable === false)
    throw new Error(
      `--artifact ${raw} cannot be verified because this tracker's task read does not report comment ids; record the evidence with \`${PLATFORM_SLUG} workflow attach\` and pass the printed attached-text id instead`,
    )
  if (!task.commentIds.map(String).includes(ref.id))
    throw new Error(`--artifact ${raw} is not a comment on ${ref.key}`)
  const untimed = FRESHNESS.untimedReason(
    FRESHNESS.taskComment,
    task.commentWrittenAt?.[ref.id],
    stepActivatedAt,
  )
  return { ref: raw, exists: true, ...(untimed ? { untimed } : {}) }
}
