import type { RecordApiClient } from './record-api-client.ts'

const unused = (): Promise<never> =>
  Promise.reject(new Error('hosted lifecycle is unused in this fixture'))

export const idleLifecycle = () => ({
  closeLifecycleChange: unused,
  openLifecycleChange: unused,
  openLifecycleFlow: unused,
  assignLifecycleFlow: unused,
  makeLifecycleFlowCurrent: unused,
  listLifecycleChanges: unused,
  listLifecycleFlows: unused,
  listLifecycleStageFailures: async () => [],
  getLifecycleChange: unused,
  listLifecycleAttempts: unused,
  listLifecycleObligations: unused,
  listLifecycleStepTexts: unused,
  convertLifecyclePlan: unused,
  moveLifecycleFlow: unused,
  listLifecycleResources: unused,
  listLifecycleClaims: unused,
  takeLifecycleLease: unused,
  renewLifecycleLease: unused,
  releaseLifecycleLease: unused,
  writeLifecycleAttempt: unused,
  writeLifecycleResourceIntent: unused,
  writeLifecycleResourceObservation: unused,
  takeLifecycleClaim: unused,
  clearLifecycleClaim: unused,
})

export const unusedLifecycle = (): Pick<
  RecordApiClient,
  | 'closeLifecycleChange'
  | 'openLifecycleChange'
  | 'openLifecycleFlow'
  | 'assignLifecycleFlow'
  | 'makeLifecycleFlowCurrent'
  | 'listLifecycleChanges'
  | 'listLifecycleFlows'
  | 'listLifecycleStageFailures'
  | 'getLifecycleChange'
  | 'listLifecycleAttempts'
  | 'listLifecycleObligations'
  | 'listLifecycleStepTexts'
  | 'convertLifecyclePlan'
  | 'moveLifecycleFlow'
  | 'listLifecycleResources'
  | 'listLifecycleClaims'
  | 'takeLifecycleLease'
  | 'renewLifecycleLease'
  | 'releaseLifecycleLease'
  | 'writeLifecycleAttempt'
  | 'writeLifecycleResourceIntent'
  | 'writeLifecycleResourceObservation'
  | 'takeLifecycleClaim'
  | 'clearLifecycleClaim'
> => ({ ...idleLifecycle(), listLifecycleFlows: async () => ({ items: [], nextCursor: null }) })
