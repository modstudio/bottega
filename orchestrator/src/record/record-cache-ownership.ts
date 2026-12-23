// concern: record-cache-ownership
/** Pure tenant ownership for one local document-cache address. */

import { recordWriteSpace } from '../../../shared/record-write-space.ts'
import { docWriteProjectName } from '../doc/doc-write-allowed.ts'

/**
 * The owner space of an address under the rule hosted writes use: its project's declared space,
 * else the personal space. `projectSpaces` holds each registered project's already resolved
 * destination (null when the register could not resolve one), so a project absent from it, or
 * mapped to null, has no determinable owner.
 */
export function recordCacheAddressOwner(input: {
  scope: string
  subject: string | null
  personalSpaceId: string | null
  projectSpaces: ReadonlyMap<string, string | null>
}): string | null {
  const project = docWriteProjectName(input.scope, input.subject)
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
