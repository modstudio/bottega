// concern: record client lifecycle contract samples
/** Keeps lifecycle request samples together for released-client replay. */

export const LIFECYCLE_RECORD_SAMPLE_NAMES = [
  'listLifecycleResources',
  'writeLifecycleResourceIntent',
  'writeLifecycleResourceObservation',
] as const

export function lifecycleRecordSampleArguments(
  sampleId: string,
  destination: { destinationSpaceId: string; projectId: string },
) {
  return {
    listLifecycleResources: () => [{ changeId: sampleId }, destination],
    writeLifecycleResourceIntent: () => [
      sampleId,
      {
        session: 'sample-session',
        epoch: 1,
        machine: 'sample-machine',
        kind: 'tree',
        path: '/sample/tree',
        branch: 'DEV-1-orch-sample',
        desired: 'present',
        observed: 'unknown',
      },
      destination,
    ],
    writeLifecycleResourceObservation: () => [
      sampleId,
      {
        session: 'sample-session',
        epoch: 1,
        machine: 'sample-machine',
        observed: 'present',
      },
      destination,
    ],
  }
}
