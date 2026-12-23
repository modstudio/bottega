// concern: record-cache-ownership
/** Pure tenant ownership for one local document-cache address. */

import { recordWriteSpace } from '../../../shared/record-write-space.ts'
import { docWriteProjectName } from '../doc/doc-write-allowed.ts'

/** Every space this machine pulls, whichever family pulls it; docs and the rest pull different sets. */
export const recordCachePulledSpaces = (cache: {
  spaces: string[]
  docSpaces: string[]
}): string[] => [...new Set([...cache.spaces, ...cache.docSpaces])]

/**
 * The owner space of an address under the rule hosted writes use: its project's declared space,
 * else the personal space. `projectSpaces` holds each registered project's already resolved
 * destination (null when the register could not resolve one), so a registered project mapped to
 * null has no determinable owner. A project absent from it is not registered on this machine and
 * its docs belong to the personal space like a project-less doc.
 */
export function recordCacheAddressOwner(input: {
  scope: string
  subject: string | null
  personalSpaceId: string | null
  projectSpaces: ReadonlyMap<string, string | null>
}): string | null {
  const named = docWriteProjectName(input.scope, input.subject)
  const project = named && input.projectSpaces.has(named) ? named : null
  const resolved = project ? input.projectSpaces.get(project) : null
  const decision = recordWriteSpace(
    project ? { kind: 'project', name: project } : { kind: 'personal' },
    {
      declaredSpaces: project ? { [project]: resolved } : {},
      personalSpaceId: input.personalSpaceId,
      memberships: resolved ? [{ spaceId: resolved, slug: resolved, permission: 'write' }] : [],
    },
  )
  return 'spaceId' in decision ? decision.spaceId : null
}

export function recordCacheSpaceOwnsAddress(input: {
  scope: string
  subject: string | null
  pullingSpaceId: string
  personalSpaceId: string | null
  projectSpaces: ReadonlyMap<string, string | null>
}): boolean {
  return recordCacheAddressOwner(input) === input.pullingSpaceId
}

export function recordCacheSpaceOwnsSubject(
  project: string,
  space: string,
  projectSpaces: ReadonlyMap<string, string | null>,
): boolean {
  return projectSpaces.get(project) === space
}
