// concern: hub command space
/** Supplies live membership and project facts to the shared CLI space decision. */
import { requestedSpace } from '../../shared/command-space.ts'
import { RECORD_SIGN_IN_REMEDY } from '../../shared/record-remedies.ts'
import { readRecordSessionTokenAsync } from '../../shared/record-session.ts'
import {
  parseRecordSpaceMemberships,
  recordSpaceMembership,
} from '../../shared/record-space-membership.ts'
import { requireRequestedRecordSpace } from '../../shared/record-write-space.ts'
import { declaredProjectSpace } from './hosted-write-mode.ts'
import { everyRegisteredProject } from './projects.ts'
import { createRecordClient, requiredRecordApiUrl } from './record-client.ts'

async function readCommandIdentity() {
  const token = await readRecordSessionTokenAsync()
  if (!token) throw new Error(RECORD_SIGN_IN_REMEDY)
  return createRecordClient({
    baseUrl: requiredRecordApiUrl(),
    headers: {},
    bearerToken: token,
  }).whoami()
}

export async function hubCommandSpace(
  requested = requestedSpace(),
  readIdentity = readCommandIdentity,
  registered = everyRegisteredProject,
) {
  if (requested === undefined) return
  const identity = await readIdentity()
  const memberships = parseRecordSpaceMemberships(identity.memberships)
  const selected = requireRequestedRecordSpace(requested, memberships)
  return {
    ...selected,
    memberSpaceIds: [
      selected.spaceId,
      ...memberships.filter((row) => row.spaceId !== selected.spaceId).map((row) => row.spaceId),
    ],
    checkProject(project: string | null) {
      if (project === null) {
        requireRequestedRecordSpace(requested, memberships, {
          kind: 'space',
          value: identity.personalSpaceId,
        })
        return
      }
      const row = registered().find(({ name }) => name === project)
      if (!row) throw new Error(`unknown project '${project}'`)
      requireRequestedRecordSpace(
        requested,
        memberships,
        { kind: 'project', name: project },
        {
          [project]: declaredProjectSpace(row.settings.space),
        },
      )
    },
    projects() {
      return new Set(
        registered()
          .filter(
            ({ settings }) =>
              recordSpaceMembership(declaredProjectSpace(settings.space) ?? '', memberships)
                ?.spaceId === selected.spaceId,
          )
          .map(({ name }) => name),
      )
    },
    includesPersonal: selected.spaceId === identity.personalSpaceId,
  }
}
