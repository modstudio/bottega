// concern: run-artifact-wait
/** Decides whether a terminal run is still publishing its artifacts. */

/** Allows loaded publication and extraction to settle beyond the measured gap. */
export const RUN_ARTIFACT_PUBLICATION_GRACE_MS = 30_000

export function shouldWaitForRunArtifacts(input: {
  terminal: boolean
  markerPresent: boolean
  finishedAtMs: number | null
  nowMs: number
  graceMs: number
}): boolean {
  return (
    input.terminal &&
    !input.markerPresent &&
    input.finishedAtMs !== null &&
    input.nowMs - input.finishedAtMs < input.graceMs
  )
}
