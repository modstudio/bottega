// concern: run-artifact-wait
/** Decides whether a terminal run is still publishing its artifacts. */

/**
 * Bounds a wait when a finalizer dies before completing publication. Compare
 * result.json and artifacts/reply.json modification times to observe the real gap.
 */
export const RUN_ARTIFACT_PUBLICATION_GRACE_MS = 30_000

export function shouldWaitForRunArtifacts(input: {
  terminal: boolean
  publishingStartedAtMs: number | null
  completionPresent: boolean
  nowMs: number
  graceMs: number
}): boolean {
  return (
    input.terminal &&
    input.publishingStartedAtMs !== null &&
    !input.completionPresent &&
    input.nowMs - input.publishingStartedAtMs < input.graceMs
  )
}
