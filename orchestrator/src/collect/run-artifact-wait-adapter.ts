// concern: run-artifact-wait-adapter
/** Reads run artifact publication facts and applies the wait decision. */

import { RUN_ARTIFACTS_COMPLETE_FILE, runArtifactsComplete } from '../run/run-artifacts.ts'
import {
  RUN_ARTIFACT_PUBLICATION_GRACE_MS,
  shouldWaitForRunArtifacts,
} from './run-artifact-wait.ts'

export type RunArtifactWaitRow = {
  record_id: string
  started_at: string
  latency_ms: number | null
}

export function runArtifactsPublishing(
  row: RunArtifactWaitRow,
  terminal: boolean,
  nowMs: number,
): boolean {
  const startedAtMs = Date.parse(row.started_at)
  const finishedAtMs =
    row.latency_ms === null || !Number.isFinite(startedAtMs) ? null : startedAtMs + row.latency_ms
  return shouldWaitForRunArtifacts({
    terminal,
    markerPresent: runArtifactsComplete(row.record_id, RUN_ARTIFACTS_COMPLETE_FILE),
    finishedAtMs,
    nowMs,
    graceMs: RUN_ARTIFACT_PUBLICATION_GRACE_MS,
  })
}
