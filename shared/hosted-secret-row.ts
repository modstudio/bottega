// concern: hosted-secret-row
/** Owns opening one hosted secret row for this machine in the active or a destination space. */

import { PLATFORM_SLUG } from './brand.ts'
import type { ConfigClient, ConfigDestination, ConfigSecret } from './config-client.ts'
import type { ConfigEnvironment } from './config-directory.ts'
import type { HostedConfigIdentity } from './hosted-config-space.ts'
import {
  HostedOpenError,
  hostedSecretIdentity,
  missingHostedDataKeyWrapError,
  openHostedSecret,
} from './hosted-secret-opening.ts'
import { machineKeyInfo, readMachineKey } from './machine-key-store.ts'
import { trustedKeysForSpace } from './trust-log-keys.ts'

export function localMachine(env: ConfigEnvironment = process.env) {
  const pair = readMachineKey(env)
  if (!pair)
    throw new Error(
      `machine key is not initialized; run \`${PLATFORM_SLUG} machine config machine init --space <slug>\``,
    )
  return machineKeyInfo(pair)
}

/** Open an already-selected secret; plaintext remains in memory. */
export async function openHostedSecretRow(
  client: ConfigClient,
  row: ConfigSecret,
  destination: ConfigDestination = {},
  machine?: Awaited<ReturnType<typeof localMachine>>,
  selectedIdentity?: HostedConfigIdentity,
): Promise<Uint8Array> {
  const local = machine ?? (await localMachine())
  const identity = selectedIdentity ?? (await hostedSecretIdentity(client, destination, local))
  const [full, key, trust] = await Promise.all([
    client.getSecret(row.key, row.scope, row.environment, destination),
    client.getDataKey(row.dekId, local.keyId, destination),
    trustedKeysForSpace(client, identity.spaceId),
  ])
  try {
    return await openHostedSecret({
      row: full,
      key,
      machine: local,
      trust,
      expected: { key: row.key, scope: row.scope, environment: row.environment },
      identity,
    })
  } catch (error) {
    if (isHostedSecretNotOpenableHere(error))
      throw await missingHostedDataKeyWrapError(client, identity, local)
    throw error
  }
}

/** Whether an open failed because this machine holds no wrap of the row's data key. */
export function isHostedSecretNotOpenableHere(error: unknown): boolean {
  return error instanceof HostedOpenError && error.reason === 'missing-wrap'
}
