// concern: record client lifecycle contract samples
/** Keeps lifecycle request samples together for released-client replay. */

export const LIFECYCLE_RECORD_SAMPLE_NAMES = [
  'clearLifecycleClaim',
  'closeLifecycleChange',
  'listLifecycleClaims',
  'listLifecycleResources',
  'takeLifecycleClaim',
  'writeLifecycleResourceIntent',
  'writeLifecycleResourceObservation',
] as const

export function lifecycleRecordSampleArguments(
  sampleId: string,
  destination: { destinationSpaceId: string; projectId: string },
) {
  return {
    closeLifecycleChange: () => [
      sampleId,
      { session: 'sample-session', epoch: 1, outcome: 'done' },
      destination,
    ],
    clearLifecycleClaim: () => [sampleId, { machine: 'sample-machine' }, destination],
    listLifecycleClaims: () => [{ resourceId: sampleId }, destination],
    listLifecycleResources: () => [{ changeId: sampleId }, destination],
    takeLifecycleClaim: () => [
      sampleId,
      {
        holderKind: 'attempt',
        holderId: sampleId,
        machine: 'sample-machine',
      },
      destination,
    ],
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
