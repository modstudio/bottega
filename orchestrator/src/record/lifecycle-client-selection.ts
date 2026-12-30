// concern: lifecycle client selection
/** Chooses the lifecycle store from this install's record authority. */

import { recordApiClient } from './record-api-client.ts'
import { localLifecycleClient } from './record-lifecycle-local.ts'
import { currentRecordWriteDecision } from './record-write-authority.ts'

export function selectLifecycleClient() {
  const local = currentRecordWriteDecision().verdict === 'local-authoritative'
  return { local, client: local ? localLifecycleClient() : recordApiClient() }
}
