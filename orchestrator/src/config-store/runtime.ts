// concern: config-store-runtime
/** Adapts the config-store factory and owns project credential binding. */

import { hostedApiFetch } from '../../../shared/bounded-fetch.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { ConfigClientError, configClient } from '../../../shared/config-client.ts'
import {
  activeConfigProject,
  ConfigValueMissingError,
  createHostedConfigStoreReadDeps,
} from '../../../shared/config-store-read.ts'
import { localMachine } from '../../../shared/hosted-secret-row.ts'
import {
  RECORD_SIGN_IN_REMEDY,
  recordSpaceMembershipRefusal,
} from '../../../shared/record-remedies.ts'
import { readRecordSessionToken } from '../../../shared/record-session.ts'
import {
  parseRecordSpaceMemberships,
  recordSpaceMembership,
} from '../../../shared/record-space-membership.ts'
import { recordWriteSpace, requestedRecordWriteSpace } from '../../../shared/record-write-space.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { trustedKeysForSpace } from '../../../shared/trust-log-keys.ts'
import { openDataKey } from '../config/data-key-access.ts'
import { personalConfigWriteDestination } from '../config/personal-config-write-destination.ts'
import { finishRotation, rotationWarnings } from '../config/rotation-finish.ts'
import type { Project } from '../project/projects.ts'
import { projectByName, projects } from '../project/projects.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'
import { createLegacyConfigReader } from './legacy-reader.ts'
import { createConfigMigrationService } from './migrate-service.ts'
import { createConfigValueRecordClient } from './record-client.ts'
import {
  type ConfigProject,
  type ConfigReadSelectors,
  createConfigStore,
  createHostedConfigStoreCrypto,
} from './service.ts'
import { typedRotation } from './typed-rotation.ts'

function configStoreFor(hosted: ReturnType<typeof configClient>) {
  const token = readRecordSessionToken()
  if (!token) throw new Error(RECORD_SIGN_IN_REMEDY)
  const read = createHostedConfigStoreReadDeps(hosted, token, createConfigValueRecordClient)
  const crypto = createHostedConfigStoreCrypto(hosted)
  return createConfigStore({
    ...read,
    crypto,
    async finishAfterSave(spaceId, retry) {
      const machine = await localMachine()
      const { userId } = await read.identity()
      const trust = await trustedKeysForSpace(hosted, spaceId)
      const key = await hosted.currentDataKey(machine.keyId, { destinationSpaceId: spaceId })
      const dek = await openDataKey(key, spaceId, machine, trust)
      const result = await finishRotation(
        {
          client: hosted,
          machine,
          who: { spaceId, userId },
          trust,
          env: process.env,
          retry,
          typed: typedRotation(read.record, crypto.open),
        },
        key,
        dek,
      )
      return rotationWarnings(result, retry)
    },
  })
}

type RuntimeConfigInput = { project?: string; space?: string; signal?: AbortSignal }

/**
 * The config scope of a project that may not be registered yet: a registered
 * project resolves by name, a candidate resolves from the space it declares.
 */
export function runtimeConfigInputForTarget(
  target: Pick<Project, 'name' | 'settings'> | null | undefined,
): RuntimeConfigInput {
  if (!target) return {}
  if (projectByName(target.name)) return { project: target.name }
  return target.settings.space ? { space: target.settings.space } : {}
}

export function runtimeConfigStore(input: RuntimeConfigInput = {}) {
  return configStoreFor(configClient(process.env, hostedApiFetch, undefined, input.signal))
}

export async function runtimeConfigValue(
  path: string,
  input: RuntimeConfigInput = {},
  selectors: ConfigReadSelectors = {},
) {
  return runtimeConfigStore(input).getConfig(path, await runtimeConfigProject(input), selectors)
}

export async function runtimeConfigMetadata(
  path: string,
  input: RuntimeConfigInput = {},
  selectors: ConfigReadSelectors = {},
) {
  return runtimeConfigStore(input).getConfigMetadata(
    path,
    await runtimeConfigProject(input),
    selectors,
  )
}

export async function runtimeConfigValueText(
  path: string,
  input: RuntimeConfigInput = {},
  selectors: ConfigReadSelectors = {},
): Promise<string> {
  return (await runtimeConfigValue(path, input, selectors)).value
}

/** Read a config value for an already resolved stable project identity. */
export async function runtimeConfigValueTextForProject(
  path: string,
  project: ConfigProject,
): Promise<string> {
  return (await configStoreFor(configClient()).getConfig(path, project)).value
}

export type OptionalConfigResolution = { state: 'absent' } | { state: 'resolved'; value: string }

export async function runtimeOptionalConfigValue(
  path: string,
  input: RuntimeConfigInput = {},
  resolve: typeof runtimeConfigValueText = runtimeConfigValueText,
): Promise<OptionalConfigResolution> {
  try {
    return { state: 'resolved', value: await resolve(path, input) }
  } catch (error) {
    if (
      error instanceof ConfigValueMissingError ||
      (error instanceof ConfigClientError && error.reason === 'not-configured')
    )
      return { state: 'absent' }
    throw error
  }
}

export function runtimeConfigMigration(destinationSpaceId?: string) {
  const hosted = configClient()
  return createConfigMigrationService({
    store: configStoreFor(hosted),
    legacy: createLegacyConfigReader(hosted, destinationSpaceId),
  })
}

async function boundConfigProject(
  project: ProjectConfigTarget,
  hosted: ReturnType<typeof configClient>,
): Promise<ConfigProject> {
  const binding = await projectCredentialBinding(project, hosted)
  return {
    id: binding.projectId,
    spaceId: binding.destinationSpaceId,
    destinationSpaceId: binding.destinationSpaceId,
  }
}

export async function runtimeAllConfigCheck(requested?: string) {
  const hosted = configClient()
  const identity = await hosted.whoami()
  const memberships = parseRecordSpaceMemberships(identity.memberships)
  const destination = requested ? resolveConfigSpace(requested, identity) : undefined
  const scopes = [
    {
      project: null,
      load: async () => destination ?? activeConfigProject(hosted),
    },
    ...projects()
      .filter(
        (project) =>
          !destination ||
          recordSpaceMembership(project.settings.space ?? '', memberships)?.spaceId ===
            destination.spaceId,
      )
      .map((project) => ({
        project: project.name,
        load: () => boundConfigProject(project, hosted),
      })),
  ]
  return configStoreFor(hosted).checkAllConfig(
    scopes,
    memberships.map(({ spaceId, slug }) => ({ id: spaceId, slug })),
    undefined,
    destination?.spaceId,
  )
}

function resolveConfigSpace(
  requested: string,
  who: Awaited<ReturnType<ReturnType<typeof configClient>['whoami']>>,
  project?: ConfigProject,
): ConfigProject {
  const decision = requestedRecordWriteSpace(
    project ? { kind: 'space', value: project.spaceId } : null,
    requested,
    {
      declaredSpaces: {},
      personalSpaceId: who.personalSpaceId,
      memberships: parseRecordSpaceMemberships(who.memberships),
    },
  )
  if ('remedy' in decision) throw new Error(decision.remedy)
  return {
    id: project?.id ?? null,
    spaceId: decision.spaceId,
    destinationSpaceId: decision.spaceId,
  }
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
    const bound = await boundConfigProject(project, hosted)
    return input.space ? resolveConfigSpace(input.space, await hosted.whoami(), bound) : bound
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
  return resolveConfigSpace(input.space, await hosted.whoami())
}

export type ProjectConfigTarget = Pick<Project, 'name' | 'settings'> & { recordId: string | null }

export function projectRecordIdentityRefusal(project: string): string {
  return renderRefusal(
    refusal(
      'config.project-no-record-identity',
      `project ${project} has no hosted record identity`,
      {
        kind: 'command',
        argv: [PLATFORM_SLUG, 'project', 'push'],
      },
    ),
  )
}

async function projectCredentialBinding(project: ProjectConfigTarget, client = configClient()) {
  if (!project.recordId) throw new Error(projectRecordIdentityRefusal(project.name))
  const who = await client.whoami()
  const destinationSpaceId = await requireProjectRecordDestination(project.name, project.settings, {
    whoami: async () => who,
  })
  const membership = recordSpaceMembership(
    destinationSpaceId,
    parseRecordSpaceMemberships(who.memberships),
  )
  if (!membership) throw new Error(recordSpaceMembershipRefusal(destinationSpaceId))
  return { projectId: project.recordId, destinationSpaceId }
}

async function parseCredentialReach(value: string, client = configClient()) {
  if (value === 'all') return null
  const slugs = value.split(',').filter(Boolean)
  if (slugs.length === 0) throw new Error('reach must be all or a comma-separated space slug list')
  const memberships = parseRecordSpaceMemberships((await client.whoami()).memberships)
  const ids: string[] = []
  for (const slug of slugs) {
    const membership = recordSpaceMembership(slug, memberships)
    if (!membership) {
      const valid = memberships
        .map((item) => item.slug)
        .sort()
        .join(', ')
      throw new Error(`unknown reach space ${slug}; choose one of: ${valid || '(none)'}`)
    }
    if (!ids.includes(membership.spaceId)) ids.push(membership.spaceId)
  }
  return ids
}

export async function runtimeReachSpaceIds(value: string): Promise<string[] | null> {
  return parseCredentialReach(value)
}
