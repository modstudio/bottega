// concern: record-write-destination
/** Adapts a record write owner to an authorized hosted request destination. */

import type { Database } from 'bun:sqlite'
import { parseRecordSpaceMemberships } from '../../../shared/record-space-membership.ts'
import { type RecordWriteOwner, recordWriteSpace } from '../../../shared/record-write-space.ts'
import { declaredRecordSpace } from '../project/declared-record-space.ts'
import { projects } from '../project/projects.ts'
import { type RecordApiClient, RecordApiRequestError } from './record-api-client.ts'
import type { RecordWriteDestination } from './record-api-client-paths.ts'

/** Active projects that declare a record space; only these can have hosted rows. */
export function projectsDeclaringRecordSpace(database?: Database): string[] {
  return projects({}, database)
    .filter((project) => declaredRecordSpace(project.settings) !== null)
    .map((project) => project.name)
}

export async function recordWriteDestination(
  client: RecordApiClient,
  owner: RecordWriteOwner | null,
  database?: Database,
): Promise<RecordWriteDestination> {
  const identity = await client.whoami()
  const registered = [...projects({}, database), ...projects({ retired: true }, database)]
  const decision = recordWriteSpace(owner, {
    declaredSpaces: Object.fromEntries(
      registered.map((project) => [project.name, declaredRecordSpace(project.settings)]),
    ),
    personalSpaceId: identity.personalSpaceId,
    memberships: parseRecordSpaceMemberships(identity.memberships),
  })
  if ('refused' in decision) throw new RecordApiRequestError(decision.remedy, 'refused', 409)
  return { destinationSpaceId: decision.spaceId }
}
