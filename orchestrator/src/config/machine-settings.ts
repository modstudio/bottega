// concern: machine-settings
/** Owns non-secret machine and hosted user settings. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  ConfigClient,
  ConfigDestination,
  ConfigScope,
  ConfigWriteDestination,
} from '../../../shared/config-client.ts'
import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import {
  configHomes,
  DISPLAY_TIMEZONE_KEY,
  deleteMachineAutonomy,
  deleteMachineValue,
  isDisplayTimezone,
  isMachineConfigKey,
  listMachineAutonomy,
  type MachineConfigKey,
  machineEnvironmentSource,
  machineValueSourceLabel,
  type ResolvedMachineConfigEntry,
  resolvedMachineEntry,
  setMachineAutonomy,
  setMachineValue,
} from '../../../shared/machine-config.ts'
import { refusal } from '../../../shared/refusal.ts'
import {
  isShipToConfigKey,
  SHIP_TO_CONFIG_KEY,
  STORED_SHIP_TO_CONFIG_ALIAS,
  storedShipToLevel,
} from '../../../shared/ship-to.ts'
import { RefusalError } from '../refusal-error.ts'
import * as configEntryPolicy from './config-entry-policy.ts'
import { assertConfigSettingWriteAllowed } from './config-setting-write-policy.ts'
import { verifyConfigWrite } from './config-write-verification.ts'
import { isNotFound } from './data-key-access.ts'
import { refreshDisplayTimezoneCache } from './display-timezone-cache.ts'
import { hostedConfigClient } from './hosted-config-call-outcome.ts'
import { switchKeystore } from './keystore-switch.ts'
import { personalConfigWriteDestination } from './personal-config-write-destination.ts'

const HOSTED_CONFIG_ENVIRONMENT = 'default'

function configExpectHostedOnlyRefusal(key: string, operation: 'set' | 'delete'): RefusalError {
  const remedy =
    operation === 'set'
      ? `drop --expect and write its machine home with \`${configEntryPolicy.setRemedy(key, 'machine')}\``
      : `drop --expect and delete its machine home with \`${PLATFORM_SLUG} config delete ${key} --machine\``
  return new RefusalError(
    refusal(
      'settings.config-expect-hosted-only',
      `refusing config key ${key}: --expect applies only to hosted values`,
      { kind: 'edit', text: remedy },
    ),
  )
}

function setMachineEntry(key: string, value: string, env: ConfigEnvironment = process.env) {
  if (key === 'machine.keystore') {
    return { key, scope: 'machine' as const, ...switchKeystore({ kind: 'set', value }, env) }
  }
  if (isMachineConfigKey(key)) {
    const stored = setMachineValue(key, value, env)
    return { key, value: String(stored), scope: 'machine' as const }
  }
  setMachineAutonomy(key, value, env)
  const storedKey = isShipToConfigKey(key) ? SHIP_TO_CONFIG_KEY : key
  return listMachineAutonomy(env).find((row) => row.key === storedKey)!
}

export function deleteMachineEntry(
  key: string,
  env: ConfigEnvironment = process.env,
): string | undefined {
  if (key === 'machine.keystore') return switchKeystore({ kind: 'delete' }, env).message
  if (isMachineConfigKey(key)) {
    deleteMachineValue(key, env)
    return
  }
  if (!configHomes(key)?.includes('machine'))
    throw new RefusalError(
      refusal(
        'settings.machine-config-key-unsupported',
        `refusing machine config key ${key}: accepted families are machine catalogue keys and autonomy.*`,
        {
          kind: 'edit',
          text: `use a machine catalogue key or an autonomy.* key; inspect machine keys with \`${PLATFORM_SLUG} config list --machine\``,
        },
      ),
    )
  deleteMachineAutonomy(key, env)
}

export async function listEntries(
  client = hostedConfigClient(),
  destination: ConfigDestination = {},
) {
  return client.listEntries(HOSTED_CONFIG_ENVIRONMENT, destination)
}

async function deleteHostedEntry(
  key: string,
  scope: ConfigScope,
  expectedRowVersion: number,
  client: ConfigClient,
  destination: ConfigWriteDestination,
) {
  return client.deleteEntry(
    key,
    { scope, environment: HOSTED_CONFIG_ENVIRONMENT, expectedRowVersion },
    destination,
  )
}

export async function getEntry(
  key: string,
  scope: ConfigScope,
  client = hostedConfigClient(),
  destination: ConfigDestination = {},
) {
  return client.getEntry(key, scope, HOSTED_CONFIG_ENVIRONMENT, destination)
}

export type ConfigReadResult = {
  key: string
  value: string
  home: import('../../../shared/machine-config.ts').ConfigHome
  source: string
  shadowed?: ResolvedMachineConfigEntry['shadowed']
  outrankingMachineValue?: string
  row?: Awaited<ReturnType<typeof getEntry>>
}

export async function setConfigEntry(
  key: string,
  value: string,
  requested: import('../../../shared/machine-config.ts').ConfigHome | undefined,
  expectedRowVersion?: number | null,
  client: ConfigClient | undefined = undefined,
  env: ConfigEnvironment = process.env,
  clientFactory: () => ConfigClient = () => hostedConfigClient(env),
  options: { destination?: ConfigWriteDestination; spaceSlug?: string } = {},
) {
  assertConfigSettingWriteAllowed(key, value, env)
  const home = configEntryPolicy.configHome(key, requested)
  if (home === 'machine') {
    if (expectedRowVersion !== undefined) throw configExpectHostedOnlyRefusal(key, 'set')
    const row = setMachineEntry(key, value, env)
    const shadowedBy = isMachineConfigKey(key) ? machineEnvironmentSource(key, env) : undefined
    return { home, row, ...(shadowedBy ? { shadowedBy } : {}) }
  }
  configEntryPolicy.validateHostedValue(key, value)
  const hostedClient = client ?? clientFactory()
  const destination = options.destination ?? (await personalConfigWriteDestination(hostedClient))
  const row = await setEntry(key, value, home, expectedRowVersion, hostedClient, destination)
  if (home === 'space')
    await verifyConfigWrite(
      hostedClient,
      row,
      destination,
      configEntryPolicy.setRemedy(key, 'space', options.spaceSlug, value),
    )
  if (key === DISPLAY_TIMEZONE_KEY) refreshDisplayTimezoneCache(value, env)
  return { home, row }
}

export async function getConfigEntry(
  key: string,
  requested: import('../../../shared/machine-config.ts').ConfigHome | undefined,
  client: ConfigClient | undefined = undefined,
  env: ConfigEnvironment = process.env,
  clientFactory: () => ConfigClient = () => hostedConfigClient(env),
  destination: ConfigDestination = {},
): Promise<ConfigReadResult> {
  const home = configEntryPolicy.configHome(key, requested, 'get')
  if (home === 'machine') {
    if (key.startsWith('autonomy.')) {
      const row = listMachineAutonomy(env).find((candidate) => candidate.key === key)
      if (!row)
        throw new Error(
          `machine.toml has no value for ${key}; write it with \`${configEntryPolicy.setRemedy(key, 'machine')}\``,
        )
      return {
        key,
        value: row.value,
        home,
        source: machineValueSourceLabel({ kind: 'machine-file' }),
      }
    }
    const machineKey = key as MachineConfigKey
    const { scope: _scope, ...resolved } = resolvedMachineEntry(machineKey, env)
    return { ...resolved, home }
  }
  const row = await getEntry(key, home, client ?? clientFactory(), destination)
  if (key === DISPLAY_TIMEZONE_KEY) {
    if (!isDisplayTimezone(row.value)) {
      refreshDisplayTimezoneCache(null, env)
      throw new Error(
        `hosted user scope has no value for ${DISPLAY_TIMEZONE_KEY}; write it with \`${configEntryPolicy.setRemedy(DISPLAY_TIMEZONE_KEY, 'user')}\``,
      )
    }
    refreshDisplayTimezoneCache(row.value, env)
  }
  const machineRow = key.startsWith('autonomy.')
    ? listMachineAutonomy(env).find((candidate) => candidate.key === key)
    : undefined
  return {
    key: row.key,
    value: row.value,
    home,
    source: home,
    outrankingMachineValue: machineRow?.value,
    row,
  }
}

async function setEntry(
  key: string,
  value: string,
  scope: ConfigScope,
  expectedRowVersion: number | null | undefined,
  client: ConfigClient,
  destination: ConfigWriteDestination,
) {
  const shipTo = isShipToConfigKey(key)
  const storedKey = shipTo ? SHIP_TO_CONFIG_KEY : key
  const storedValue = shipTo ? (storedShipToLevel(value) ?? value) : value
  let version = expectedRowVersion
  if (version === undefined) {
    version = null
    try {
      version = (await getEntry(storedKey, scope, client, destination)).rowVersion
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }
  const written = await client.putEntry(
    storedKey,
    {
      scope,
      environment: HOSTED_CONFIG_ENVIRONMENT,
      value: storedValue,
      expectedRowVersion: version,
    },
    destination,
  )
  if (shipTo) {
    try {
      const alias = await getEntry(STORED_SHIP_TO_CONFIG_ALIAS, scope, client, destination)
      await deleteHostedEntry(
        STORED_SHIP_TO_CONFIG_ALIAS,
        scope,
        alias.rowVersion,
        client,
        destination,
      )
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }
  return written
}

export async function deleteEntry(
  key: string,
  scope: ConfigScope,
  expectedRowVersion: number | undefined,
  client: ConfigClient,
  destination: ConfigWriteDestination,
) {
  const version = expectedRowVersion ?? (await getEntry(key, scope, client, destination)).rowVersion
  return deleteHostedEntry(key, scope, version, client, destination)
}

export async function deleteConfigEntry(
  key: string,
  requested: import('../../../shared/machine-config.ts').ConfigHome | undefined,
  expectedRowVersion?: number,
  client: ConfigClient | undefined = undefined,
  env: ConfigEnvironment = process.env,
  clientFactory: () => ConfigClient = () => hostedConfigClient(env),
  destination?: ConfigWriteDestination,
): Promise<{ home: import('../../../shared/machine-config.ts').ConfigHome; message?: string }> {
  assertConfigSettingWriteAllowed(key, undefined, env)
  const home = configEntryPolicy.configHome(key, requested)
  if (home === 'machine') {
    if (expectedRowVersion !== undefined) throw configExpectHostedOnlyRefusal(key, 'delete')
    const message = deleteMachineEntry(key, env)
    return { home, ...(message === undefined ? {} : { message }) }
  }

  const hostedClient = client ?? clientFactory()
  const target = destination ?? (await personalConfigWriteDestination(hostedClient))
  if (isShipToConfigKey(key)) {
    const rows = (await listEntries(hostedClient, target)).filter(
      (row) => row.scope === home && isShipToConfigKey(row.key),
    )
    if (!rows.length) await deleteEntry(key, home, expectedRowVersion, hostedClient, target)
    for (const row of rows)
      await deleteEntry(
        row.key,
        home,
        row.key === key ? (expectedRowVersion ?? row.rowVersion) : row.rowVersion,
        hostedClient,
        target,
      )
  } else await deleteEntry(key, home, expectedRowVersion, hostedClient, target)
  if (key === DISPLAY_TIMEZONE_KEY) refreshDisplayTimezoneCache(null, env)
  return { home }
}
