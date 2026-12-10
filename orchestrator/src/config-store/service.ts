// concern: config-store-service
/** The one config read/write service. It alone composes record calls with secret sealing/opening. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { DataKey, ConfigClient as HostedConfigClient } from '../../../shared/config-client.ts'
import {
  type ConfigType,
  configResolutionScope,
  configVariable,
  configVariableCollision,
  isReservedConfigVariable,
  isSecretConfigType,
  resolveConfigCandidate,
  validateConfigValue,
} from '../../../shared/config-store.ts'
import { hostedSecretIdentity, openHostedSecret } from '../../../shared/hosted-secret-opening.ts'
import { localMachine } from '../../../shared/hosted-secret-row.ts'
import { generateDataKey, sealValue } from '../../../shared/secret-envelope.ts'
import { trustedKeysForSpace } from '../../../shared/trust-log-keys.ts'
import { credentialHint } from '../config/credential-presentation.ts'
import {
  encoded,
  isNotFound,
  openDataKey,
  wrapRecipientKeyIds,
  wrapsForRecipients,
} from '../config/data-key-access.ts'
import {
  RECORD_CONNECTION_ENV_NAMES,
  RECORD_CONNECTION_WORKER_REFUSAL,
} from '../sandbox/record-connection-env.ts'
import {
  type ConfigCheckTransport,
  declaredConfigCheck,
  runDeclaredConfigCheck,
} from './provider-check.ts'
import {
  type ConfigValue,
  type ConfigValueAddress,
  type ConfigValueRecordClient,
  ConfigValueRecordClientError,
} from './record-client.ts'

export type ConfigProject = { id: string | null; spaceId: string; destinationSpaceId: string }
export type ConfigSetScope = 'personal' | 'shared'
export type ConfigReadSelectors = {
  mode?: 'live' | 'test' | 'default'
  environment?: 'local'
}
export type ConfigStoreCrypto = {
  seal(input: {
    value: string
    rowVersion: number
    address: ConfigValueAddress
    spaceId: string
  }): Promise<{ envelope: string; dekId: string; hint: string }>
  open(input: { row: ConfigValue; spaceId: string }): Promise<string>
}
export type ConfigStoreDeps = {
  record: ConfigValueRecordClient
  crypto: ConfigStoreCrypto
  identity(): Promise<{ userId: string; personalSpaceId: string | null }>
}

export type ListedConfig = Omit<ConfigValue, 'envelope'> & { ownerSpaceId: string }
export type ResolvedConfig = { path: string; variable: string; type: ConfigType; value: string }
export type SetConfigInput = {
  path: string
  type: ConfigType
  value: string
  project: ConfigProject
  scope: ConfigSetScope
  account?: boolean
  reachSpaceIds?: string[] | null
  mode?: 'live' | 'test' | 'default'
  environment?: 'local'
}
export type DeleteConfigInput = Pick<
  SetConfigInput,
  'path' | 'project' | 'scope' | 'account' | 'mode' | 'environment'
>
export type ConfigValueComparison = 'absent' | 'equal' | 'different'

export function configValueAddress(input: {
  path: string
  scope: ConfigSetScope
  project: ConfigProject
  mode?: 'live' | 'test' | 'default'
  environment?: 'local'
}): ConfigValueAddress {
  return {
    path: input.path,
    scope: input.scope === 'personal' ? 'user' : 'space',
    projectId: input.project.id,
    mode: input.mode ?? 'default',
    environment: input.environment ?? 'local',
  }
}

const listedConfig = (row: ConfigValue & { ownerSpaceId: string }): ListedConfig => ({
  id: row.id,
  path: row.path,
  variable: row.variable,
  type: row.type,
  mode: row.mode,
  environment: row.environment,
  scope: row.scope,
  projectId: row.projectId,
  reachSpaceIds: row.reachSpaceIds,
  plainValue: row.plainValue,
  dekId: row.dekId,
  hint: row.hint,
  rowVersion: row.rowVersion,
  updatedAt: row.updatedAt,
  ownerSpaceId: row.ownerSpaceId,
})

async function writableDataKey(
  client: HostedConfigClient,
  spaceId: string,
  machine: Awaited<ReturnType<typeof localMachine>>,
) {
  const destination = { destinationSpaceId: spaceId }
  const trust = await trustedKeysForSpace(client, spaceId)
  let key: DataKey
  try {
    key = await client.currentDataKey(machine.keyId, destination)
  } catch (error) {
    if (!isNotFound(error)) throw error
    const dek = generateDataKey()
    const dekId = crypto.randomUUID()
    const registered = await client.listMachineKeys(destination)
    const wraps = await wrapsForRecipients(
      dek,
      { spaceId, dekId, dekVersion: 1 },
      machine,
      trust,
      wrapRecipientKeyIds(registered, trust),
    )
    await client.createDataKey({ dekId, version: 1, wraps }, destination)
    key = await client.getDataKey(dekId, machine.keyId, destination)
    return { key, dek, trust }
  }
  return { key, dek: await openDataKey(key, spaceId, machine, trust), trust }
}

export function createHostedConfigStoreCrypto(client: HostedConfigClient): ConfigStoreCrypto {
  return {
    async seal(input) {
      const machine = await localMachine()
      const identity = await hostedSecretIdentity(
        client,
        { destinationSpaceId: input.spaceId },
        machine,
      )
      const { key, dek } = await writableDataKey(client, input.spaceId, machine)
      return {
        envelope: encoded(
          sealValue({
            dek,
            plaintext: new TextEncoder().encode(input.value),
            valueContext: {
              spaceId: input.spaceId,
              userId: input.address.scope === 'user' ? identity.userId : null,
              keyName: `${input.address.path}#${input.address.mode}@${input.address.environment}`,
              environment: input.address.environment,
              dekId: key.id,
              rowVersion: input.rowVersion,
            },
          }),
        ),
        dekId: key.id,
        hint: credentialHint(input.value),
      }
    },
    async open(input) {
      if (!input.row.envelope || !input.row.dekId)
        throw new Error('config secret response has no envelope or data key')
      const machine = await localMachine()
      const identity = await hostedSecretIdentity(
        client,
        { destinationSpaceId: input.spaceId },
        machine,
      )
      const [key, trust] = await Promise.all([
        client.getDataKey(input.row.dekId, machine.keyId, {
          destinationSpaceId: input.spaceId,
        }),
        trustedKeysForSpace(client, input.spaceId),
      ])
      const plaintext = await openHostedSecret({
        row: {
          key: `${input.row.path}#${input.row.mode}@${input.row.environment}`,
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
        expected: {
          key: `${input.row.path}#${input.row.mode}@${input.row.environment}`,
          scope: input.row.scope,
          environment: input.row.environment,
        },
        identity,
      })
      return new TextDecoder('utf-8', { fatal: true }).decode(plaintext)
    },
  }
}

async function candidates(deps: ConfigStoreDeps, path: string | undefined, project: ConfigProject) {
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

async function setConfigValue(deps: ConfigStoreDeps, input: SetConfigInput): Promise<ListedConfig> {
  const reachable = await checkConfigValueWrite(deps, input)
  const destinationSpaceId = input.project.destinationSpaceId
  const variable = configVariable(input.path)
  const address = configValueAddress(input)
  const existing = reachable.find(
    (row) =>
      row.ownerSpaceId === destinationSpaceId &&
      row.path === input.path &&
      row.scope === address.scope &&
      row.projectId === address.projectId &&
      row.mode === address.mode &&
      row.environment === address.environment,
  )
  const common = {
    ...address,
    variable,
    type: input.type,
    reachSpaceIds: configReach(input),
    expectedRowVersion: existing?.rowVersion ?? null,
  }
  const secret = isSecretConfigType(input.type)
    ? await deps.crypto.seal({
        value: input.value,
        rowVersion: (existing?.rowVersion ?? 0) + 1,
        address,
        spaceId: destinationSpaceId,
      })
    : null
  const written = await deps.record.put(
    secret ? { ...common, ...secret } : { ...common, plainValue: input.value },
    { destinationSpaceId },
  )
  try {
    const readBack = await openStoredValue(
      deps,
      isSecretConfigType(input.type)
        ? { ...written, envelope: secret?.envelope }
        : await deps.record.get(address, { destinationSpaceId }),
      destinationSpaceId,
    )
    if (readBack !== input.value) throw new Error('read-back value differs')
  } catch (error) {
    await deps.record.delete(
      { ...address, expectedRowVersion: written.rowVersion },
      { destinationSpaceId },
    )
    const remedy = isSecretConfigType(input.type)
      ? `repair machine trust, then run ${PLATFORM_SLUG} config set ${input.path} --type ${input.type}`
      : `run ${PLATFORM_SLUG} config set ${input.path} --type ${input.type} again`
    throw new Error(
      `config ${input.path} failed read-back after write and was removed; ${remedy}`,
      {
        cause: error,
      },
    )
  }
  const { envelope: _envelope, ...listed } = written
  return { ...listed, ownerSpaceId: destinationSpaceId }
}

async function checkConfigValueWrite(deps: ConfigStoreDeps, input: SetConfigInput) {
  if (!validateConfigValue(input.type, input.value))
    throw new Error(
      `config ${input.path} is not a valid ${input.type}; provide a valid value and retry`,
    )
  const reachable = await candidates(deps, undefined, input.project)
  const variable = configVariable(input.path)
  if (isReservedConfigVariable(variable))
    throw new Error(
      `config ${input.path} generates reserved variable ${variable}; choose another path`,
    )
  const collision = configVariableCollision(input.path, reachable)
  if (collision)
    throw new Error(
      `config ${input.path} generates ${collision.variable}, already used by ${collision.path}; choose a non-colliding path`,
    )
  return reachable
}

function configReach(input: SetConfigInput): string[] | null {
  if (!input.account) return null
  return input.reachSpaceIds === undefined ? [input.project.spaceId] : input.reachSpaceIds
}

async function listConfigValues(
  deps: ConfigStoreDeps,
  project: ConfigProject,
  pathPrefix?: string,
): Promise<ListedConfig[]> {
  const rows = await candidates(deps, undefined, project)
  return rows.filter((row) => !pathPrefix || row.path.startsWith(pathPrefix)).map(listedConfig)
}

async function selectedConfigValue(
  deps: ConfigStoreDeps,
  path: string,
  project: ConfigProject,
  selectors: ConfigReadSelectors = {},
): Promise<ListedConfig> {
  const mode = selectors.mode ?? 'default'
  const environment = selectors.environment ?? 'local'
  const selected = resolveConfigCandidate(
    (await candidates(deps, path, project)).filter(
      (row) => row.mode === mode && row.environment === environment,
    ),
    project.id,
  )
  if (!selected)
    throw new Error(
      `config ${path} is missing; run ${PLATFORM_SLUG} config set ${path} --type <type>`,
    )
  return listedConfig(selected)
}

async function readSelectedConfigValue(
  deps: ConfigStoreDeps,
  selected: ListedConfig,
): Promise<string> {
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
  const value = await openStoredValue(deps, row, selected.ownerSpaceId)
  if (value === undefined)
    throw new Error(
      `config ${selected.path} has no readable value; run ${PLATFORM_SLUG} config set ${selected.path} --type ${selected.type}`,
    )
  return value
}

async function openStoredValue(deps: ConfigStoreDeps, row: ConfigValue, spaceId: string) {
  return isSecretConfigType(row.type) ? deps.crypto.open({ row, spaceId }) : row.plainValue
}

async function resolveConfigValue(
  deps: ConfigStoreDeps,
  path: string,
  project: ConfigProject,
  selectors: ConfigReadSelectors = {},
): Promise<ResolvedConfig> {
  const selected = await selectedConfigValue(deps, path, project, selectors)
  const value = await readSelectedConfigValue(deps, selected)
  return { path, variable: selected.variable, type: selected.type, value }
}

async function compareConfigValue(
  deps: ConfigStoreDeps,
  input: SetConfigInput,
): Promise<ConfigValueComparison> {
  const address = configValueAddress(input)
  let row: ConfigValue
  try {
    row = await deps.record.get(address, {
      destinationSpaceId: input.project.destinationSpaceId,
    })
  } catch (error) {
    if (error instanceof ConfigValueRecordClientError && error.status === 404) return 'absent'
    throw error
  }
  const expectedReach = configReach(input)
  if (
    row.type !== input.type ||
    JSON.stringify(row.reachSpaceIds ?? null) !== JSON.stringify(expectedReach)
  )
    return 'different'
  const value = await openStoredValue(deps, row, input.project.destinationSpaceId)
  return value === input.value ? 'equal' : 'different'
}

async function deleteConfigValue(deps: ConfigStoreDeps, input: DeleteConfigInput) {
  const destinationSpaceId = input.project.destinationSpaceId
  const address = configValueAddress(input)
  const matching = (await candidates(deps, input.path, input.project)).filter(
    (row) =>
      row.ownerSpaceId === destinationSpaceId &&
      row.path === address.path &&
      row.scope === address.scope &&
      row.projectId === address.projectId &&
      row.mode === address.mode &&
      row.environment === address.environment,
  )
  if (!matching.length)
    throw new Error(
      `config ${input.path} was not found at the selected address; run ${PLATFORM_SLUG} config list to see existing addresses`,
    )
  if (matching.length > 1)
    throw new Error(
      `config ${input.path} matched more than one row at the selected address: ${matching
        .map((row) => `${row.id} (space ${row.ownerSpaceId})`)
        .join(', ')}`,
    )
  return deps.record.delete(
    { ...address, expectedRowVersion: matching[0]!.rowVersion },
    { destinationSpaceId },
  )
}

async function runWithConfigValues<T>(
  deps: ConfigStoreDeps,
  paths: readonly string[] | null,
  project: ConfigProject,
  selectors: ConfigReadSelectors,
  callerEnvironment: Readonly<Record<string, string | undefined>>,
  run: (
    environment: Record<string, string | undefined>,
    skippedVariables: readonly string[],
  ) => Promise<T>,
) {
  const selectedPaths = paths ?? (await selectedConfigPaths(deps, project, selectors))
  if (
    callerEnvironment.BOTTEGA_DEPTH !== undefined &&
    selectedPaths.some((path) => RECORD_CONNECTION_ENV_NAMES.has(configVariable(path)))
  )
    throw new Error(RECORD_CONNECTION_WORKER_REFUSAL)
  const values = await Promise.all(
    selectedPaths.map((path) => resolveConfigValue(deps, path, project, selectors)),
  )
  const environment = { ...callerEnvironment }
  const skippedVariables: string[] = []
  for (const value of values) {
    if (isReservedConfigVariable(value.variable) || value.variable in callerEnvironment) {
      skippedVariables.push(value.variable)
      continue
    }
    environment[value.variable] = value.value
  }
  return run(environment, skippedVariables)
}

async function selectedConfigPaths(
  deps: ConfigStoreDeps,
  project: ConfigProject,
  selectors: ConfigReadSelectors,
) {
  const mode = selectors.mode ?? 'default'
  const environment = selectors.environment ?? 'local'
  return [
    ...new Set(
      (await listConfigValues(deps, project))
        .filter((row) => row.mode === mode && row.environment === environment)
        .map((row) => row.path),
    ),
  ]
}

const unchecked = (path: string, error: unknown) => ({
  path,
  status: 'unchecked' as const,
  reason: error instanceof Error ? error.message : String(error),
})

async function checkOneConfigValue(
  deps: ConfigStoreDeps,
  path: string,
  project: ConfigProject,
  selectors: ConfigReadSelectors,
  transport: ConfigCheckTransport,
) {
  const declaration = declaredConfigCheck(path)
  if (!declaration) return unchecked(path, 'no check is declared')
  let selected: ListedConfig
  let value: string
  try {
    selected = await selectedConfigValue(deps, path, project, selectors)
    value = await readSelectedConfigValue(deps, selected)
  } catch (error) {
    return unchecked(path, error)
  }
  let siblingUrl: string | undefined
  if ('siblingPath' in declaration) {
    const siblingAddress = configValueAddress({
      path: declaration.siblingPath,
      scope: selected.scope === 'user' ? 'personal' : 'shared',
      project: { ...project, id: selected.projectId },
      mode: selected.mode as 'live' | 'test' | 'default',
      environment: selected.environment as 'local',
    })
    const sibling = (await candidates(deps, declaration.siblingPath, project)).find((row) => {
      const rowAddress = configValueAddress({
        path: row.path,
        scope: row.scope === 'user' ? 'personal' : 'shared',
        project: { ...project, id: row.projectId },
        mode: row.mode as 'live' | 'test' | 'default',
        environment: row.environment as 'local',
      })
      return (
        row.ownerSpaceId === selected.ownerSpaceId &&
        Object.entries(siblingAddress).every(
          ([key, value]) => rowAddress[key as keyof ConfigValueAddress] === value,
        )
      )
    })
    if (!sibling)
      return unchecked(path, `same-address sibling ${declaration.siblingPath} is missing`)
    try {
      siblingUrl = await readSelectedConfigValue(deps, listedConfig(sibling))
    } catch (error) {
      return unchecked(path, error)
    }
  }
  return runDeclaredConfigCheck({ path, value, siblingUrl, transport })
}

async function checkConfigValues(
  deps: ConfigStoreDeps,
  project: ConfigProject,
  selectors: ConfigReadSelectors,
  transport: ConfigCheckTransport,
) {
  const paths = await selectedConfigPaths(deps, project, selectors)
  return Promise.all(
    paths.map((path) => checkOneConfigValue(deps, path, project, selectors, transport)),
  )
}

export function createConfigStore(deps: ConfigStoreDeps) {
  return {
    getConfig: (path: string, project: ConfigProject, selectors: ConfigReadSelectors = {}) =>
      selectedConfigValue(deps, path, project, selectors),
    compareConfigValue: (input: SetConfigInput) => compareConfigValue(deps, input),
    checkConfigValue: (input: SetConfigInput) => checkConfigValueWrite(deps, input).then(() => {}),
    setConfig: (input: SetConfigInput) => setConfigValue(deps, input),
    listConfig: (project: ConfigProject, pathPrefix?: string) =>
      listConfigValues(deps, project, pathPrefix),
    deleteConfig: (input: DeleteConfigInput) => deleteConfigValue(deps, input),
    runWithConfig: <T>(
      paths: readonly string[] | null,
      project: ConfigProject,
      selectors: ConfigReadSelectors,
      callerEnvironment: Readonly<Record<string, string | undefined>>,
      run: (
        environment: Record<string, string | undefined>,
        skippedVariables: readonly string[],
      ) => Promise<T>,
    ) => runWithConfigValues(deps, paths, project, selectors, callerEnvironment, run),
    checkConfig: (
      project: ConfigProject,
      selectors: ConfigReadSelectors = {},
      transport: ConfigCheckTransport = fetch,
    ) => checkConfigValues(deps, project, selectors, transport),
  }
}
