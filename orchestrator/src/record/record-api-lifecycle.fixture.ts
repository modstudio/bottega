import type { RecordApiClient } from './record-api-client.ts'

const unused = (): Promise<never> =>
  Promise.reject(new Error('hosted lifecycle is unused in this fixture'))

export const idleLifecycle = () => ({
  openLifecycleChange: unused,
  listLifecycleChanges: unused,
  getLifecycleChange: unused,
  listLifecycleAttempts: unused,
  listLifecycleResources: unused,
  takeLifecycleLease: unused,
  renewLifecycleLease: unused,
  releaseLifecycleLease: unused,
  writeLifecycleAttempt: unused,
  writeLifecycleResourceIntent: unused,
  writeLifecycleResourceObservation: unused,
})

export const unusedLifecycle = (): Pick<
  RecordApiClient,
  | 'openLifecycleChange'
  | 'listLifecycleChanges'
  | 'getLifecycleChange'
  | 'listLifecycleAttempts'
  | 'listLifecycleResources'
  | 'takeLifecycleLease'
  | 'renewLifecycleLease'
  | 'releaseLifecycleLease'
  | 'writeLifecycleAttempt'
  | 'writeLifecycleResourceIntent'
  | 'writeLifecycleResourceObservation'
> => idleLifecycle()
