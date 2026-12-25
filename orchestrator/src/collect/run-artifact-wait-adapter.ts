// concern: run-artifact-wait-adapter
/** Reads run artifact publication facts and applies the wait decision. */

import {
  runArtifactsComplete,
  runArtifactsPublishingStartedAt,
} from '../run/run-artifact-markers.ts'
import {
  RUN_ARTIFACT_PUBLICATION_GRACE_MS,
  shouldWaitForRunArtifacts,
} from './run-artifact-wait.ts'

export type RunArtifactWaitRow = {
  record_id: string
}

export function runArtifactsPublishing(
  row: RunArtifactWaitRow,
  terminal: boolean,
  nowMs: number,
): boolean {
  return shouldWaitForRunArtifacts({
    terminal,
    publishingStartedAtMs: runArtifactsPublishingStartedAt(row.record_id),
    completionPresent: runArtifactsComplete(row.record_id),
    nowMs,
    graceMs: RUN_ARTIFACT_PUBLICATION_GRACE_MS,
  })
}
