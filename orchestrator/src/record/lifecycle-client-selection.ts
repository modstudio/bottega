// concern: lifecycle client selection
/** Chooses the lifecycle store from this install's record authority. */

import type { Database } from 'bun:sqlite'
import type { Project } from '../project/project-read.ts'
import { type RecordApiClient, recordApiClient } from './record-api-client.ts'
import { localLifecycleClient } from './record-lifecycle-local.ts'
import { requireProjectRecordDestination } from './record-project-destination-client.ts'
import { currentRecordWriteDecision, throwIfRecordRefused } from './record-write-authority.ts'

/** The local store has no spaces, so every local call names this destination. */
export const LOCAL_LIFECYCLE_DESTINATION = { destinationSpaceId: '' } as const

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
    /** Change resume keeps the space its configuration binds, not the project's declared space. */
    hostedDestination?: () => Promise<string>
  } = {},
) {
  const selected = selectLifecycleClient(options.database, options.hostedClient)
  if (selected.local) return { ...selected, destination: LOCAL_LIFECYCLE_DESTINATION }
  const destinationSpaceId = await (options.hostedDestination?.() ??
    requireProjectRecordDestination(project.name, project.settings, selected.client, options))
  return { ...selected, destination: { destinationSpaceId } }
}
