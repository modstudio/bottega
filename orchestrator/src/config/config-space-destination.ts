// concern: config space destination
/** Resolves a setting space slug to the destination used by every config surface. */

import type { ConfigWriteDestination } from '../../../shared/config-client.ts'

type SpaceProjectResolver = (input: { space: string }) => Promise<{
  destinationSpaceId: string
}>

export async function resolveConfigSpaceDestination(
  space: string,
  resolveProject: SpaceProjectResolver,
): Promise<ConfigWriteDestination> {
  const project = await resolveProject({ space })
  return { destinationSpaceId: project.destinationSpaceId }
}
