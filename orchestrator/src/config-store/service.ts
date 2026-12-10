// concern: config-store-service
/** The one config read/write service. It alone composes record calls with secret sealing/opening. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { DataKey, ConfigClient as HostedConfigClient } from '../../../shared/config-client.ts'
import {
  type ConfigType,
  configResolutionScope,
  configVariable,
  configVariableCollision,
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
  type ConfigCheckTransport,
  declaredConfigCheck,
  runDeclaredConfigCheck,
} from './provider-check.ts'
import type { ConfigValue, ConfigValueAddress, ConfigValueRecordClient } from './record-client.ts'

export type ConfigProject = { id: string | null; spaceId: string }
export type ConfigSetScope = 'personal' | 'shared'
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
    destinationSpaceId: project.spaceId,
  })
  const personal =
    identity.personalSpaceId && identity.personalSpaceId !== project.spaceId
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
            ownerSpaceId: fromPersonalSpace ? identity.personalSpaceId! : project.spaceId,
          },
        ]
      : []
  })
}

async function setConfigValue(deps: ConfigStoreDeps, input: SetConfigInput): Promise<ListedConfig> {
  if (!validateConfigValue(input.type, input.value))
    throw new Error(
      `config ${input.path} is not a valid ${input.type}; provide a valid value and retry`,
    )
  const identity = await deps.identity()
  const destinationSpaceId = input.account ? identity.personalSpaceId : input.project.spaceId
  if (!destinationSpaceId)
    throw new Error('personal config space is unavailable; sign in again and retry')
  const projectId = input.account ? null : input.project.id
  const reachable = await candidates(deps, undefined, input.project)
  const collision = configVariableCollision(input.path, reachable)
  if (collision)
    throw new Error(
      `config ${input.path} generates ${collision.variable}, already used by ${collision.path}; choose a non-colliding path`,
    )
  const address: ConfigValueAddress = {
    path: input.path,
    scope: input.scope === 'personal' ? 'user' : 'space',
    projectId,
    mode: input.mode ?? 'default',
    environment: input.environment ?? 'local',
  }
  const existing = reachable.find(
    (row) =>
      row.ownerSpaceId === destinationSpaceId &&
      row.path === input.path &&
      row.scope === address.scope &&
      row.projectId === projectId &&
      row.mode === address.mode &&
      row.environment === address.environment,
  )
  const common = {
    ...address,
    variable: configVariable(input.path),
    type: input.type,
    reachSpaceIds: input.account
      ? input.reachSpaceIds === undefined
        ? [input.project.spaceId]
        : input.reachSpaceIds
      : null,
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
    const readBack = isSecretConfigType(input.type)
      ? await deps.crypto.open({
          row: { ...written, envelope: secret?.envelope },
          spaceId: destinationSpaceId,
        })
      : (await deps.record.get(address, { destinationSpaceId })).plainValue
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

export function createConfigStore(deps: ConfigStoreDeps) {
  const listConfig = async (
    project: ConfigProject,
    pathPrefix?: string,
  ): Promise<ListedConfig[]> => {
    const rows = await candidates(deps, undefined, project)
    return rows.filter((row) => !pathPrefix || row.path.startsWith(pathPrefix)).map(listedConfig)
  }

  const selectedConfig = async (path: string, project: ConfigProject): Promise<ListedConfig> => {
    const rows = await candidates(deps, path, project)
    const selected = resolveConfigCandidate(rows, project.id)
    if (!selected)
      throw new Error(
        `config ${path} is missing; run ${PLATFORM_SLUG} config set ${path} --type <type>`,
      )
    return listedConfig(selected)
  }

  const readSelectedValue = async (selected: ListedConfig): Promise<string> => {
    const value = isSecretConfigType(selected.type)
      ? await deps.crypto.open({
          row: await deps.record.get(
            {
              path: selected.path,
              scope: selected.scope,
              projectId: selected.projectId,
              mode: selected.mode,
              environment: selected.environment,
            },
            { destinationSpaceId: selected.ownerSpaceId },
          ),
          spaceId: selected.ownerSpaceId,
        })
      : selected.plainValue
    if (value === undefined)
      throw new Error(
        `config ${selected.path} has no readable value; run ${PLATFORM_SLUG} config set ${selected.path} --type ${selected.type}`,
      )
    return value
  }

  const resolveConfig = async (path: string, project: ConfigProject): Promise<ResolvedConfig> => {
    const selected = await selectedConfig(path, project)
    const value = await readSelectedValue(selected)
    return { path, variable: selected.variable, type: selected.type, value }
  }

  const getConfig = selectedConfig

  const setConfig = (input: SetConfigInput) => setConfigValue(deps, input)

  const deleteConfig = async (input: DeleteConfigInput) => {
    const identity = await deps.identity()
    const destinationSpaceId = input.account ? identity.personalSpaceId : input.project.spaceId
    if (!destinationSpaceId)
      throw new Error('personal config space is unavailable; sign in again and retry')
    const address = {
      path: input.path,
      scope: input.scope === 'personal' ? ('user' as const) : ('space' as const),
      projectId: input.account ? null : input.project.id,
      mode: input.mode ?? 'default',
      environment: input.environment ?? 'local',
    }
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
      throw new Error(`config ${input.path} was not found at the selected address`)
    if (matching.length > 1)
      throw new Error(
        `config ${input.path} matched more than one row at the selected address: ${matching
          .map((row) => `${row.id} (space ${row.ownerSpaceId})`)
          .join(', ')}`,
      )
    const row = matching[0]!
    return deps.record.delete(
      {
        ...address,
        expectedRowVersion: row.rowVersion,
      },
      { destinationSpaceId },
    )
  }

  const runWithConfig = async <T>(
    paths: readonly string[] | null,
    project: ConfigProject,
    run: (environment: Record<string, string>) => Promise<T>,
  ) => {
    const selectedPaths = paths ?? [...new Set((await listConfig(project)).map((row) => row.path))]
    const values = await Promise.all(selectedPaths.map((path) => resolveConfig(path, project)))
    return run(Object.fromEntries(values.map((value) => [value.variable, value.value])))
  }

  const checkConfig = async (project: ConfigProject, transport: ConfigCheckTransport = fetch) => {
    const paths = [...new Set((await listConfig(project)).map((row) => row.path))]
    return Promise.all(
      paths.map(async (path) => {
        const declaration = declaredConfigCheck(path)
        if (!declaration)
          return { path, status: 'unchecked' as const, reason: 'no check is declared' }
        let selected: ListedConfig
        let value: string
        try {
          selected = await selectedConfig(path, project)
          value = await readSelectedValue(selected)
        } catch (error) {
          return {
            path,
            status: 'unchecked' as const,
            reason: error instanceof Error ? error.message : String(error),
          }
        }
        let siblingUrl: string | undefined
        if ('siblingPath' in declaration) {
          const sibling = (await candidates(deps, declaration.siblingPath, project)).find(
            (row) =>
              row.ownerSpaceId === selected.ownerSpaceId &&
              row.scope === selected.scope &&
              row.projectId === selected.projectId &&
              row.mode === selected.mode &&
              row.environment === selected.environment,
          )
          if (!sibling)
            return {
              path,
              status: 'unchecked' as const,
              reason: `same-address sibling ${declaration.siblingPath} is missing`,
            }
          try {
            siblingUrl = await readSelectedValue(listedConfig(sibling))
          } catch (error) {
            return {
              path,
              status: 'unchecked' as const,
              reason: error instanceof Error ? error.message : String(error),
            }
          }
        }
        return runDeclaredConfigCheck({ path, value, siblingUrl, transport })
      }),
    )
  }

  return {
    resolveConfig,
    getConfig,
    setConfig,
    listConfig,
    deleteConfig,
    runWithConfig,
    checkConfig,
  }
}
