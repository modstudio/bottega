// concern: config setting write policy
/** Authorizes operator-only setting writes before any setting store is changed. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { isDelegationKey } from '../../../shared/delegation-mode.ts'
import {
  isShipToConfigKey,
  SHIP_TO_CONFIG_KEY,
  SHIP_TO_VALUES,
  storedShipToLevel,
} from '../../../shared/ship-to.ts'
import { isOrchWorkerProcess, type ProcessInventory } from '../run/run-process.ts'
import { workerRunUserOnlyRefusal } from './config-refusals.ts'

export function assertConfigSettingWriteAllowed(
  key: string,
  value: string | undefined,
  env: Record<string, string | undefined> = process.env,
  pid = process.pid,
  inventory?: ProcessInventory,
): void {
  const normalized = value === undefined ? { key, value } : shipToWrite(key, value)
  if (operatorOnlyMachineKey(key) && isOrchWorkerProcess(env, pid, inventory)) {
    const machineFlag = isDelegationKey(normalized.key) ? '--machine ' : ''
    throw workerRunUserOnlyRefusal(
      `${PLATFORM_SLUG} machine config ${normalized.value === undefined ? `delete ${machineFlag}${normalized.key}` : `set ${machineFlag}${normalized.key} ${normalized.value}`}`,
    )
  }
  if (value !== undefined && isShipToConfigKey(key) && storedShipToLevel(value) === undefined)
    throw new Error(`invalid autonomy.ship-to; expected one of ${SHIP_TO_VALUES.join(', ')}`)
}

function operatorOnlyMachineKey(key: string): boolean {
  return key.startsWith('autonomy.') || isDelegationKey(key)
}

function shipToWrite(key: string, value: string): { key: string; value: string } {
  if (!isShipToConfigKey(key)) return { key, value }
  return { key: SHIP_TO_CONFIG_KEY, value: storedShipToLevel(value) ?? value }
}
