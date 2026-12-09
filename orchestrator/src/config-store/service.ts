// concern: config-store-service
/** The one config read/write service. It alone composes record calls with secret sealing/opening. */

import type { DataKey, ConfigClient as HostedConfigClient } from '../../../shared/config-client.ts'
import {
  type ConfigType,
  configVariable,
  configVariableCollision,
  isSecretConfigType,
  type ConfigScope as ResolutionScope,
  resolveConfigCandidate,
  validateConfigValue,
} from '../../../shared/config-store/core.ts'
import type {
  ConfigValue,
  ConfigValueAddress,
  ConfigValueRecordClient,
} from '../../../shared/config-store/record-client.ts'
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

export type ListedConfig = Omit<ConfigValue, 'envelope'>
export type ResolvedConfig = { path: string; variable: string; type: ConfigType; value: string }
export type SetConfigInput = {
  path: string
  type: ConfigType
  value: string
  project: ConfigProject
  scope: ConfigSetScope
  account?: boolean
  mode?: 'live' | 'test' | 'default'
  environment?: 'local'
}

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
              keyName: input.address.path,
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
          key: input.row.path,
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
          key: input.row.path,
          scope: input.row.scope,
          environment: input.row.environment,
        },
        identity,
      })
      return new TextDecoder('utf-8', { fatal: true }).decode(plaintext)
    },
  }
}

function resolutionScope(
  row: ConfigValue,
  project: ConfigProject,
  fromPersonalSpace: boolean,
): ResolutionScope | null {
  if (row.scope === 'space')
    return row.projectId === project.id ? (row.projectId ? 'shared-project' : 'shared-space') : null
  if (row.projectId === project.id && row.projectId !== null) return 'personal-project'
  if (row.projectId === null && fromPersonalSpace && row.reachSpaceIds?.includes(project.spaceId))
    return 'personal-account'
  if (row.projectId === null && !fromPersonalSpace) return 'personal-space'
  return null
}

async function candidates(deps: ConfigStoreDeps, path: string, project: ConfigProject) {
  const identity = await deps.identity()
  const destination = await deps.record.list({ path }, { destinationSpaceId: project.spaceId })
  const personal =
    identity.personalSpaceId && identity.personalSpaceId !== project.spaceId
      ? await deps.record.list({ path }, { destinationSpaceId: identity.personalSpaceId })
      : []
  return [
    ...destination.map((row) => ({ row, fromPersonalSpace: false })),
    ...personal.map((row) => ({ row, fromPersonalSpace: true })),
  ].flatMap(({ row, fromPersonalSpace }) => {
    const scope = resolutionScope(row, project, fromPersonalSpace)
    return scope
      ? [
          {
            ...row,
            scopeOrder: scope,
            scope: row.scope,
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
  const reachable = await deps.record.list({}, { destinationSpaceId })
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
    reachSpaceIds: input.account ? [input.project.spaceId] : null,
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
    throw new Error(
      `config ${input.path} did not open after write and was removed; set it again after repairing machine trust`,
      { cause: error },
    )
  }
  const { envelope: _envelope, ...listed } = written
  return listed
}

export function createConfigStore(deps: ConfigStoreDeps) {
  const listConfig = async (project: ConfigProject, path?: string): Promise<ListedConfig[]> => {
    const rows = path
      ? await candidates(deps, path, project)
      : await deps.record.list({}, { destinationSpaceId: project.spaceId })
    return rows.map(({ envelope: _envelope, ...row }) => row)
  }

  const resolveConfig = async (path: string, project: ConfigProject): Promise<ResolvedConfig> => {
    const rows = await candidates(deps, path, project)
    const selected = resolveConfigCandidate(
      rows.map((row) => ({ ...row, recordScope: row.scope, scope: row.scopeOrder })),
      project.id,
    )
    if (!selected)
      throw new Error(`config ${path} is missing; call setConfig for ${path} and retry`)
    const value = isSecretConfigType(selected.type)
      ? await deps.crypto.open({
          row: await deps.record.get(
            {
              path: selected.path,
              scope: selected.recordScope,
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
      throw new Error(`config ${path} has no readable value; call setConfig for ${path} and retry`)
    return { path, variable: selected.variable, type: selected.type, value }
  }

  const setConfig = (input: SetConfigInput) => setConfigValue(deps, input)

  const deleteConfig = async (row: ListedConfig, destinationSpaceId: string) =>
    deps.record.delete(
      {
        path: row.path,
        scope: row.scope,
        projectId: row.projectId,
        mode: row.mode,
        environment: row.environment,
        expectedRowVersion: row.rowVersion,
      },
      { destinationSpaceId },
    )

  const runWithConfig = async <T>(
    paths: readonly string[],
    project: ConfigProject,
    run: (environment: Record<string, string>) => Promise<T>,
  ) => {
    const values = await Promise.all(paths.map((path) => resolveConfig(path, project)))
    return run(Object.fromEntries(values.map((value) => [value.variable, value.value])))
  }

  return { resolveConfig, setConfig, listConfig, deleteConfig, runWithConfig }
}

export const resolveConfig = (deps: ConfigStoreDeps, path: string, project: ConfigProject) =>
  createConfigStore(deps).resolveConfig(path, project)
export const setConfig = (
  deps: ConfigStoreDeps,
  input: Parameters<ReturnType<typeof createConfigStore>['setConfig']>[0],
) => createConfigStore(deps).setConfig(input)
export const listConfig = (deps: ConfigStoreDeps, project: ConfigProject, path?: string) =>
  createConfigStore(deps).listConfig(project, path)
export const deleteConfig = (
  deps: ConfigStoreDeps,
  row: ListedConfig,
  destinationSpaceId: string,
) => createConfigStore(deps).deleteConfig(row, destinationSpaceId)
export const runWithConfig = <T>(
  deps: ConfigStoreDeps,
  paths: readonly string[],
  project: ConfigProject,
  run: (environment: Record<string, string>) => Promise<T>,
) => createConfigStore(deps).runWithConfig(paths, project, run)
