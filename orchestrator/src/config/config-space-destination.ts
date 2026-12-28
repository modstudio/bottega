// concern: config space destination
/** Resolves a setting space slug to the destination used by every config surface. */

import type { ConfigWriteDestination } from '../../../shared/config-client.ts'

type SpaceProjectResolver = (input: { space: string; project?: string }) => Promise<{
  destinationSpaceId: string
}>

export async function resolveConfigSpaceDestination(
  space: string,
  resolveProject: SpaceProjectResolver,
  project?: string,
): Promise<ConfigWriteDestination> {
  const scope = await resolveProject(project ? { space, project } : { space })
  return { destinationSpaceId: scope.destinationSpaceId }
}
