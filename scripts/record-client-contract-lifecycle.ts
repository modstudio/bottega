// concern: record client lifecycle contract samples
/** Keeps lifecycle request samples together for released-client replay. */

export const LIFECYCLE_RECORD_SAMPLE_NAMES = [
  'assignLifecycleFlow',
  'clearLifecycleClaim',
  'closeLifecycleChange',
  'convertLifecyclePlan',
  'listLifecycleClaims',
  'listLifecycleFlows',
  'listLifecycleObligations',
  'listLifecycleStepTexts',
  'moveLifecycleFlow',
  'listLifecycleResources',
  'makeLifecycleFlowCurrent',
  'openLifecycleFlow',
  'takeLifecycleClaim',
  'writeLifecycleResourceIntent',
  'writeLifecycleResourceObservation',
] as const

export function lifecycleRecordSampleArguments(
  sampleId: string,
  destination: { destinationSpaceId: string; projectId: string },
) {
  const flowFence = { id: sampleId, session: 'sample-session', epoch: 1 }
  return {
    assignLifecycleFlow: () => [{ ...flowFence, taskKey: 'DEV-1', kind: 'fix' }, destination],
    makeLifecycleFlowCurrent: () => [flowFence, destination],
    openLifecycleFlow: () => [
      { projectId: destination.projectId, session: 'sample-session', machine: 'sample-machine' },
      destination,
    ],
    closeLifecycleChange: () => [
      sampleId,
      { session: 'sample-session', epoch: 1, outcome: 'done' },
      destination,
    ],
    convertLifecyclePlan: () => [
      {
        projectId: destination.projectId,
        cursorId: sampleId,
        revision: 1,
        workflow: 'sample-workflow',
        cursorTaskKey: 'DEV-1',
        taskKey: 'DEV-1',
        state: 'active',
        kind: 'feature',
        localRun: false,
        apply: false,
        pin: {
          workflowVersionId: sampleId,
          catalogueVersionId: sampleId,
          arguments: { key: 'DEV-1' },
          stepPlan: null,
          stage: 'plan',
          trail: [{ n: 1, slug: 'frame', note: 'sample', at: '2027-01-01T00:00:00.000Z' }],
        },
      },
      destination,
    ],
    clearLifecycleClaim: () => [sampleId, { machine: 'sample-machine' }, destination],
    listLifecycleObligations: () => [{ changeId: sampleId }, destination],
    listLifecycleStepTexts: () => [{ changeId: sampleId }, destination],
    moveLifecycleFlow: () => [
      sampleId,
      { session: flowFence.session, epoch: flowFence.epoch },
      destination,
    ],
    listLifecycleFlows: () => [
      { projectId: sampleId, taskKeys: ['DEV-1', 'DEV-2'], session: 'fixture', open: true },
      destination,
    ],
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
