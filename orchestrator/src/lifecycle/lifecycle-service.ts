// concern: lifecycle-service
/** The single lifecycle entry point; adapters call the hosted record client through this port. */

import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { nextLifecycleAction } from './lifecycle-next.ts'

export function lifecycleService(client: RecordLifecycleClient) {
  return {
    open: client.openLifecycleChange,
    list: client.listLifecycleChanges,
    get: client.getLifecycleChange,
    attempts: client.listLifecycleAttempts,
    takeLease: client.takeLifecycleLease,
    renewLease: client.renewLifecycleLease,
    releaseLease: client.releaseLifecycleLease,
    writeAttempt: client.writeLifecycleAttempt,
    next: nextLifecycleAction,
  }
}
