// concern: lifecycle client selection
/** Chooses the lifecycle store from this install's record authority. */

import type { Database } from 'bun:sqlite'
import { recordApiClient } from './record-api-client.ts'
import { localLifecycleClient } from './record-lifecycle-local.ts'
import { currentRecordWriteDecision, throwIfRecordRefused } from './record-write-authority.ts'

export function selectLifecycleClient(database?: Database) {
  const decision = currentRecordWriteDecision(database)
  throwIfRecordRefused(decision)
  const local = decision.verdict === 'local-authoritative'
  return { local, client: local ? localLifecycleClient(database) : recordApiClient() }
}
