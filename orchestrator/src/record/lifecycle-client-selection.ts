// concern: lifecycle client selection
/** Chooses the lifecycle store from this install's record authority. */

import type { Database } from 'bun:sqlite'
import type { Project } from '../project/project-read.ts'
import { type RecordApiClient, recordApiClient } from './record-api-client.ts'
import { localLifecycleClient } from './record-lifecycle-local.ts'
import { requireProjectRecordDestination } from './record-project-destination-client.ts'
import { currentRecordWriteDecision, throwIfRecordRefused } from './record-write-authority.ts'

export function selectLifecycleClient(database?: Database, hostedClient?: RecordApiClient) {
  const decision = currentRecordWriteDecision(database)
  throwIfRecordRefused(decision)
  return decision.verdict === 'local-authoritative'
    ? { local: true as const, client: localLifecycleClient(database) }
    : { local: false as const, client: hostedClient ?? recordApiClient() }
}

export async function lifecycleProjectClient(
  project: Pick<Project, 'name' | 'settings'>,
  options: {
    database?: Database
    hostedClient?: RecordApiClient
    refuseUndeclaredLocally?: true
    hostedDestination?: () => Promise<string>
  } = {},
) {
  const selected = selectLifecycleClient(options.database, options.hostedClient)
  const destination = {
    destinationSpaceId: selected.local
      ? ''
      : await (options.hostedDestination?.() ??
          requireProjectRecordDestination(
            project.name,
            project.settings,
            selected.client,
            options,
          )),
  }
  return { ...selected, destination }
}
