// concern: config-store-runtime
/** Adapts the one config-store factory to the signed-in record and project register. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { configClient } from '../../../shared/config-client.ts'
import {
  activeConfigProject,
  createHostedConfigStoreReadDeps,
} from '../../../shared/config-store-read.ts'
import { RECORD_SIGN_IN_REMEDY } from '../../../shared/record-remedies.ts'
import { readRecordSessionToken } from '../../../shared/record-session.ts'
import { parseRecordSpaceMemberships } from '../../../shared/record-space-membership.ts'
import { recordSpaceOwnerDestination } from '../../../shared/record-space-owner-destination.ts'
import { recordWriteSpace } from '../../../shared/record-write-space.ts'
import { parseCredentialReach, projectCredentialBinding } from '../config/credential-service.ts'
import { personalConfigWriteDestination } from '../config/personal-config-write-destination.ts'
import { projectByName } from '../project/projects.ts'
import { createLegacyConfigReader } from './legacy-reader.ts'
import { createConfigMigrationService } from './migrate-service.ts'
import { createConfigValueRecordClient } from './record-client.ts'
import {
  type ConfigProject,
  type ConfigReadSelectors,
  createConfigStore,
  createHostedConfigStoreCrypto,
} from './service.ts'

function configStoreFor(hosted: ReturnType<typeof configClient>) {
  const token = readRecordSessionToken()
  if (!token) throw new Error(RECORD_SIGN_IN_REMEDY)
  const read = createHostedConfigStoreReadDeps(hosted, token, createConfigValueRecordClient)
  return createConfigStore({
    ...read,
    crypto: createHostedConfigStoreCrypto(hosted),
  })
}

export function runtimeConfigStore() {
  return configStoreFor(configClient())
}

export async function runtimeConfigValue(
  path: string,
  input: { project?: string } = {},
  selectors: ConfigReadSelectors = {},
) {
  return runtimeConfigStore().getConfig(path, await runtimeConfigProject(input), selectors)
}

export async function runtimeConfigValueText(
  path: string,
  input: { project?: string } = {},
  selectors: ConfigReadSelectors = {},
): Promise<string> {
  return (await runtimeConfigValue(path, input, selectors)).value
}

export function runtimeConfigMigration() {
  const hosted = configClient()
  return createConfigMigrationService({
    store: configStoreFor(hosted),
    legacy: createLegacyConfigReader(hosted),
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
    return {
      id: binding.projectId,
      spaceId: binding.destinationSpaceId,
      destinationSpaceId: binding.destinationSpaceId,
    }
  }
  if (input.account) {
    const who = await hosted.whoami()
    const resolution = recordWriteSpace(
      { kind: 'space', value: who.activeSpaceId },
      {
        declaredSpaces: {},
        personalSpaceId: who.personalSpaceId,
        memberships: parseRecordSpaceMemberships(who.memberships),
      },
    )
    if ('refused' in resolution) throw new Error(resolution.remedy)
    const destination = await personalConfigWriteDestination(hosted)
    return {
      id: null,
      spaceId: resolution.spaceId,
      destinationSpaceId: destination.destinationSpaceId,
    }
  }
  if (!input.space) return activeConfigProject(hosted)
  const memberships = parseRecordSpaceMemberships((await hosted.whoami()).memberships)
  const decision = recordSpaceOwnerDestination(
    `${PLATFORM_SLUG} config set`,
    { space: input.space },
    [],
    memberships,
  )
  if (decision.kind === 'refused') throw new Error(decision.remedy)
  if (decision.kind === 'other-owner') throw new Error('config owner was not resolved')
  return { id: null, spaceId: decision.spaceId, destinationSpaceId: decision.spaceId }
}

export async function runtimeReachSpaceIds(value: string): Promise<string[] | null> {
  return parseCredentialReach(value)
}
