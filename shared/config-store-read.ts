// concern: config-store-read
/** Owns config_value record reads, resolution order, and value opening. */

import { hostedApiFetch } from './bounded-fetch.ts'
import { PLATFORM_SLUG } from './brand.ts'
import { type ConfigClient, ConfigClientError, type ConfigScope } from './config-client.ts'
import {
  type ConfigCandidate,
  type ConfigType,
  configResolutionScope,
  configValueKeyName,
  isSecretConfigType,
  parseConfigPath,
  resolveConfigCandidate,
} from './config-store.ts'
import type { CredentialPreferencePayload } from './credential.ts'
import { credentialPayerFromScope, resolveCredential } from './credential-resolution.ts'
import { type HostedConfigIdentity, readHostedConfigIdentity } from './hosted-config-space.ts'
import { hostedSecretIdentity, openHostedSecret } from './hosted-secret-opening.ts'
import { localMachine } from './hosted-secret-row.ts'
import { resolveRecordApiUrl } from './record-api-url.ts'
import { CONFIG_VALUES_PAGE_LIMIT } from './record-paging-contract.ts'
import { recordSpaceMembershipRefusal } from './record-remedies.ts'
import { recordRequestHeaders } from './record-request-headers.ts'
import { parseRecordSpaceMemberships, recordSpaceMembership } from './record-space-membership.ts'
import { recordWriteSpace } from './record-write-space.ts'
import { trustedKeysForSpace } from './trust-log-keys.ts'

export type ConfigValue = {
  id: string
  path: string
  variable: string
  type: ConfigType
  mode: string
  environment: string
  scope: ConfigScope
  projectId: string | null
  reachSpaceIds: string[] | null
  plainValue?: string
  envelope?: string
  dekId: string | null
  hint: string | null
  rowVersion: number
  updatedAt: string
}

export type ConfigValueAddress = Pick<
  ConfigValue,
  'path' | 'mode' | 'environment' | 'scope' | 'projectId'
>
export type ConfigValueDestination = { destinationSpaceId: string }
export type ConfigProject = { id: string | null; spaceId: string; destinationSpaceId: string }
export type ConfigReadSelectors = {
  mode?: 'live' | 'test' | 'default'
  environment?: 'local'
  credentialPreference?: boolean
}
export type ListedConfig = Omit<ConfigValue, 'envelope'> & { ownerSpaceId: string }
export type SelectedConfig = ConfigValue & { ownerSpaceId: string }
type ResolvedConfigCandidate = SelectedConfig & ConfigCandidate

/** Render the one config-set remedy, including legacy references that are not valid paths. */
export function configSetRemedy(path: string, type?: string): string {
  let resolvedType = type
  if (!resolvedType) {
    try {
      resolvedType = parseConfigPath(path).at(-1)
    } catch {
      return `replace legacy config reference ${path} with a slash-delimited config path`
    }
  }
  return `${PLATFORM_SLUG} config set ${path} --type ${resolvedType}`
}

function missingConfigRemedy(path: string): string {
  const remedy = configSetRemedy(path)
  return remedy.startsWith(`${PLATFORM_SLUG} `) ? `run ${remedy}` : remedy
}

export class ConfigValueMissingError extends Error {
  readonly path: string

  constructor(path: string) {
    super(`config ${path} is missing; ${missingConfigRemedy(path)}`)
    this.name = 'ConfigValueMissingError'
    this.path = path
  }
}

type Transport = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export class ConfigValueRequestError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ConfigValueRequestError'
    this.status = status
  }
}

export function createConfigValueRecordReadClient(input: {
  baseUrl: string
  token: string
  transport?: Transport
}) {
  const transport = input.transport ?? fetch
  const request = async <T>(path: string, destination: ConfigValueDestination) => {
    let response: Response
    try {
      response = await transport(`${input.baseUrl}${path}`, {
        headers: recordRequestHeaders({
          bearerToken: input.token,
          destinationSpaceId: destination.destinationSpaceId,
        }),
      })
    } catch {
      throw new ConfigClientError('unreachable', path)
    }
    let body: T & { error?: string }
    try {
      body = (await response.json()) as T & { error?: string }
    } catch {
      throw new ConfigClientError('response', path, response.status)
    }
    if (!response.ok)
      throw new ConfigValueRequestError(
        response.status,
        body.error ?? `config value route returned HTTP ${response.status}`,
      )
    return body
  }
  const query = (values: Record<string, string | null | undefined>) => {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(values)) if (value != null) search.set(key, value)
    return `?${search}`
  }
  return {
    async list(
      filters: { projectId?: string | null; path?: string; mode?: string; environment?: string },
      destination: ConfigValueDestination,
    ) {
      const items: ConfigValue[] = []
      let after: string | null = null
      do {
        const page: { items: ConfigValue[]; nextCursor: string | null } = await request<{
          items: ConfigValue[]
          nextCursor: string | null
        }>(
          `/v1/config/values${query({ ...filters, projectId: filters.projectId === null ? '' : filters.projectId, limit: String(CONFIG_VALUES_PAGE_LIMIT), after })}`,
          destination,
        )
        items.push(...page.items)
        after = page.nextCursor
      } while (after)
      return items
    },
    get(address: ConfigValueAddress, destination: ConfigValueDestination) {
      return request<ConfigValue>(
        `/v1/config/value${query({ ...address, projectId: address.projectId ?? '' })}`,
        destination,
      )
    },
  }
}

export type ConfigValueRecordReadClient = ReturnType<typeof createConfigValueRecordReadClient>
export type ConfigStoreReadDeps = {
  record: ConfigValueRecordReadClient
  identity(): Promise<{ userId: string; personalSpaceId: string | null }>
  readCredentialPreferences(
    input: Pick<
      CredentialPreferencePayload,
      'projectId' | 'provider' | 'name' | 'type' | 'mode' | 'environment'
    >,
    destination: ConfigValueDestination,
  ): Promise<CredentialPreferencePayload[]>
}
export type ConfigValueOpener = (input: { row: ConfigValue; spaceId: string }) => Promise<string>

type ConfigValueRecordReadFactory<RecordClient extends ConfigValueRecordReadClient> = (
  input: Parameters<typeof createConfigValueRecordReadClient>[0],
) => RecordClient

/** Compose signed-in hosted record reads and their identity through one shared adapter. */
export function createHostedConfigStoreReadDeps<
  RecordClient extends ConfigValueRecordReadClient = ConfigValueRecordReadClient,
>(
  client: Pick<ConfigClient, 'whoami' | 'readCredentialPreferences'>,
  token: string,
  createRecord: ConfigValueRecordReadFactory<RecordClient> = createConfigValueRecordReadClient as ConfigValueRecordReadFactory<RecordClient>,
): Omit<ConfigStoreReadDeps, 'record'> & { record: RecordClient } {
  let identity: Promise<{ userId: string; personalSpaceId: string | null }> | undefined
  return {
    record: createRecord({
      baseUrl: resolveRecordApiUrl().replace(/\/$/, ''),
      token,
      transport: hostedApiFetch,
    }),
    identity: () =>
      (identity ??= client
        .whoami()
        .then((who) => ({ userId: who.user.id, personalSpaceId: who.personalSpaceId }))),
    readCredentialPreferences: (input, destination) =>
      client.readCredentialPreferences(input, destination),
  }
}

async function selectCredentialConfigValue(
  deps: ConfigStoreReadDeps,
  path: string,
  project: ConfigProject,
  mode: 'live' | 'test' | 'default',
  environment: 'local',
  candidates: ResolvedConfigCandidate[],
): Promise<ResolvedConfigCandidate | null> {
  const [provider, nameOrType, maybeType] = parseConfigPath(path)
  const name = maybeType ? nameOrType! : null
  const type = maybeType ?? nameOrType!
  const [identity, preferences] = await Promise.all([
    deps.identity(),
    deps.readCredentialPreferences(
      { projectId: project.id, provider: provider!, name, type, mode, environment },
      { destinationSpaceId: project.destinationSpaceId },
    ),
  ])
  const result = resolveCredential({
    userId: identity.userId,
    personalSpaceId: identity.personalSpaceId,
    spaceId: project.destinationSpaceId,
    projectId: project.id,
    provider: provider!,
    name,
    type,
    mode,
    environment,
    candidates: candidates.map((row) => ({
      ...row,
      spaceId: row.ownerSpaceId,
      payer: credentialPayerFromScope(row.scope),
      provider: provider!,
      name,
      type: row.type,
      mode,
      environment,
      ...(row.resolutionScope === 'personal-account'
        ? {
            account: {
              ownerUserId: identity.userId,
              reachSpaceIds: row.reachSpaceIds,
            },
          }
        : {}),
    })),
    preferences,
  })
  return result.kind === 'resolved' ? result.credential : null
}

export async function configCandidates(
  deps: ConfigStoreReadDeps,
  path: string | undefined,
  project: ConfigProject,
): Promise<ResolvedConfigCandidate[]> {
  const identity = await deps.identity()
  const destination = await deps.record.list(path ? { path } : {}, {
    destinationSpaceId: project.destinationSpaceId,
  })
  const personal =
    identity.personalSpaceId && identity.personalSpaceId !== project.destinationSpaceId
      ? await deps.record.list(path ? { path } : {}, {
          destinationSpaceId: identity.personalSpaceId,
        })
      : []
  return [
    ...destination.map((row) => ({ row, fromPersonalSpace: false })),
    ...personal.map((row) => ({ row, fromPersonalSpace: true })),
  ].flatMap(({ row, fromPersonalSpace }) => {
    const resolutionScope = configResolutionScope(row, project, fromPersonalSpace)
    return resolutionScope
      ? [
          {
            ...row,
            resolutionScope,
            ownerSpaceId: fromPersonalSpace
              ? identity.personalSpaceId!
              : project.destinationSpaceId,
          },
        ]
      : []
  })
}

export async function selectConfigValue(
  deps: ConfigStoreReadDeps,
  path: string,
  project: ConfigProject,
  selectors: ConfigReadSelectors = {},
): Promise<SelectedConfig> {
  const mode = selectors.mode ?? 'default'
  const environment = selectors.environment ?? 'local'
  const candidates = (await configCandidates(deps, path, project)).filter(
    (row) => row.mode === mode && row.environment === environment,
  )
  const selected = selectors.credentialPreference
    ? await selectCredentialConfigValue(deps, path, project, mode, environment, candidates)
    : resolveConfigCandidate(candidates, project.id)
  if (!selected) throw new ConfigValueMissingError(path)
  return loadConfigValue(deps, selected)
}

export async function loadConfigValue(
  deps: ConfigStoreReadDeps,
  selected: SelectedConfig,
): Promise<SelectedConfig> {
  const row = await deps.record.get(
    {
      path: selected.path,
      scope: selected.scope,
      projectId: selected.projectId,
      mode: selected.mode,
      environment: selected.environment,
    },
    { destinationSpaceId: selected.ownerSpaceId },
  )
  return { ...row, ownerSpaceId: selected.ownerSpaceId }
}

export async function openSelectedConfigValue(
  selected: SelectedConfig,
  openSecret: ConfigValueOpener,
): Promise<string> {
  const value = isSecretConfigType(selected.type)
    ? await openSecret({ row: selected, spaceId: selected.ownerSpaceId })
    : selected.plainValue
  if (value === undefined)
    throw new Error(
      `config ${selected.path} has no readable value; run ${configSetRemedy(selected.path, selected.type)}`,
    )
  return value
}

/** Resolve one typed configuration path through the shared read path. */
export async function getConfig(
  deps: ConfigStoreReadDeps,
  openSecret: ConfigValueOpener,
  path: string,
  project: ConfigProject,
  selectors: ConfigReadSelectors = {},
): Promise<SelectedConfig & { value: string }> {
  const selected = await selectConfigValue(deps, path, project, selectors)
  return { ...selected, value: await openSelectedConfigValue(selected, openSecret) }
}

export function createHostedConfigValueOpener(
  client: ConfigClient,
  env: Readonly<Record<string, string | undefined>> = process.env,
  selectedIdentity?: HostedConfigIdentity,
): ConfigValueOpener {
  return async (input) => {
    if (!input.row.envelope || !input.row.dekId)
      throw new Error('config secret response has no envelope or data key')
    const machine = await localMachine(env)
    const identity =
      selectedIdentity?.spaceId === input.spaceId
        ? selectedIdentity
        : await hostedSecretIdentity(
            client,
            { destinationSpaceId: input.spaceId },
            machine,
            readHostedConfigIdentity(env),
          )
    const [key, trust] = await Promise.all([
      client.getDataKey(input.row.dekId, machine.keyId, {
        destinationSpaceId: input.spaceId,
      }),
      trustedKeysForSpace(client, input.spaceId, env),
    ])
    const keyName = configValueKeyName(input.row)
    const plaintext = await openHostedSecret({
      row: {
        key: keyName,
        scope: input.row.scope,
        environment: input.row.environment,
        dekId: input.row.dekId,
        rowVersion: input.row.rowVersion,
        updatedAt: input.row.updatedAt,
        envelope: input.row.envelope,
      },
      key,
      machine,
      trust,
      expected: { key: keyName, scope: input.row.scope, environment: input.row.environment },
      identity,
    })
    return new TextDecoder('utf-8', { fatal: true }).decode(plaintext)
  }
}

/** Resolve the unflagged config address in the signed-in active record space. */
export async function activeConfigProject(
  client: Pick<ConfigClient, 'whoami'>,
): Promise<ConfigProject> {
  const who = await client.whoami()
  const memberships = parseRecordSpaceMemberships(who.memberships)
  const decision = recordWriteSpace(
    { kind: 'space', value: who.activeSpaceId },
    { declaredSpaces: {}, personalSpaceId: who.personalSpaceId, memberships },
  )
  if ('refused' in decision) throw new Error(decision.remedy)
  const membership = recordSpaceMembership(decision.spaceId, memberships)
  if (!membership) throw new Error(recordSpaceMembershipRefusal(decision.spaceId))
  return { id: null, spaceId: decision.spaceId, destinationSpaceId: decision.spaceId }
}
