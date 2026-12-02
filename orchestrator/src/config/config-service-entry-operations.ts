// concern: config-command-service-entry-operations
/** Owns the small hosted and machine entry operations used by config-service. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type ConfigClient,
  ConfigClientError,
  type ConfigDestination,
  type ConfigScope,
  type ConfigWriteDestination,
} from '../../../shared/config-client.ts'
import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import { HOSTED_CONFIG_ENVIRONMENT } from '../../../shared/hosted-secret-opening.ts'
import {
  configHomes,
  deleteMachineAutonomy,
  deleteMachineValue,
  isMachineConfigKey,
  listMachineAutonomy,
  setMachineAutonomy,
  setMachineValue,
} from '../../../shared/machine-config.ts'
import { isShipToConfigKey, SHIP_TO_CONFIG_KEY } from '../../../shared/ship-to.ts'
import { hostedConfigClient } from './hosted-config-call-outcome.ts'
import { pinnedConfigDestination } from './secret-write-target.ts'

export function setMachineEntry(key: string, value: string, env: ConfigEnvironment = process.env) {
  if (isMachineConfigKey(key)) {
    const stored = setMachineValue(key, value, env)
    return { key, value: String(stored), scope: 'machine' as const }
  }
  setMachineAutonomy(key, value, env)
  const storedKey = isShipToConfigKey(key) ? SHIP_TO_CONFIG_KEY : key
  return listMachineAutonomy(env).find((row) => row.key === storedKey)!
}

export function deleteMachineEntry(key: string, env: ConfigEnvironment = process.env): void {
  if (isMachineConfigKey(key)) {
    deleteMachineValue(key, env)
    return
  }
  if (!configHomes(key)?.includes('machine'))
    throw new Error(
      `refusing machine config key ${key}: accepted families are machine catalogue keys and autonomy.*; inspect machine keys with \`${PLATFORM_SLUG} machine config list --machine\``,
    )
  deleteMachineAutonomy(key, env)
}

export async function listEntries(
  client = hostedConfigClient(),
  destination: ConfigDestination = {},
) {
  return client.listEntries(HOSTED_CONFIG_ENVIRONMENT, destination)
}

export async function deleteEntry(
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

export async function listSecrets(
  client = hostedConfigClient(),
  env: ConfigEnvironment = process.env,
) {
  return client.listSecrets(HOSTED_CONFIG_ENVIRONMENT, await pinnedConfigDestination(client, env))
}

export async function ignoredHostedScopes(
  key: string,
  clientFactory: () => ConfigClient,
): Promise<ConfigScope[]> {
  try {
    const rows = await clientFactory().listEntries(HOSTED_CONFIG_ENVIRONMENT)
    return rows
      .filter((row) => row.key === key)
      .map((row) => row.scope)
      .sort()
  } catch (error) {
    if (error instanceof ConfigClientError && error.reason === 'not-configured') return []
    throw error
  }
}
