// concern: config-store-runtime
/** Adapts the one config-store factory to the signed-in record and project register. */

import { hostedApiFetch } from '../../../shared/bounded-fetch.ts'
import { configClient } from '../../../shared/config-client.ts'
import { resolveRecordApiUrl } from '../../../shared/record-api-url.ts'
import { RECORD_SIGN_IN_REMEDY } from '../../../shared/record-remedies.ts'
import { readRecordSessionToken } from '../../../shared/record-session.ts'
import {
  parseRecordSpaceMemberships,
  recordSpaceMembership,
} from '../../../shared/record-space-membership.ts'
import { projectCredentialBinding } from '../config/credential-service.ts'
import { projectByName } from '../project/projects.ts'
import { createConfigValueRecordClient } from './record-client.ts'
import { createConfigStore, createHostedConfigStoreCrypto, type ConfigProject } from './service.ts'

export function runtimeConfigStore() {
  const token = readRecordSessionToken()
  if (!token) throw new Error(RECORD_SIGN_IN_REMEDY)
  const hosted = configClient()
  return createConfigStore({
    record: createConfigValueRecordClient({
      baseUrl: resolveRecordApiUrl().replace(/\/$/, ''),
      token,
      transport: hostedApiFetch,
    }),
    crypto: createHostedConfigStoreCrypto(hosted),
    identity: async () => {
      const who = await hosted.whoami()
      return { userId: who.user.id, personalSpaceId: who.personalSpaceId }
    },
  })
}

export async function runtimeConfigProject(input: {
  project?: string
  space?: string
  account?: boolean
}): Promise<ConfigProject> {
  const hosted = configClient()
  if (input.project) {
    const project = projectByName(input.project)
    if (!project) throw new Error(`no project ${input.project}`)
    const binding = await projectCredentialBinding(project, hosted)
    return { id: binding.projectId, spaceId: binding.destinationSpaceId }
  }
  const who = await hosted.whoami()
  if (input.account) {
    if (!who.personalSpaceId) throw new Error('personal config space is unavailable; sign in again')
    return { id: null, spaceId: who.personalSpaceId }
  }
  if (input.space) {
    const membership = recordSpaceMembership(
      input.space,
      parseRecordSpaceMemberships(who.memberships),
    )
    if (!membership) throw new Error(`unknown record space ${input.space}`)
    return { id: null, spaceId: membership.spaceId }
  }
  if (!who.activeSpaceId) throw new Error('no active record space; select one and retry')
  return { id: null, spaceId: who.activeSpaceId }
}

export async function runtimeReachSpaceIds(value: string): Promise<string[] | null> {
  if (value === 'all') return null
  const hosted = configClient()
  const memberships = parseRecordSpaceMemberships((await hosted.whoami()).memberships)
  return value
    .split(',')
    .filter(Boolean)
    .map((slug) => {
      const membership = recordSpaceMembership(slug, memberships)
      if (!membership) throw new Error(`unknown reach space ${slug}`)
      return membership.spaceId
    })
}
