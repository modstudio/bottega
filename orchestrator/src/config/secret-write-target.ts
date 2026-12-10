// concern: hosted-secret-write-target
/** Owns the pinned-space policy for flagged and unflagged sealed-secret commands. */
import type { ConfigClient, ConfigWriteDestination } from '../../../shared/config-client.ts'
import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import { readHostedConfigIdentity } from '../../../shared/hosted-config-space.ts'
import { pinnedHostedSecretDestination } from '../../../shared/hosted-secret-opening.ts'

export async function pinnedConfigDestination(
  client: ConfigClient,
  env: ConfigEnvironment = process.env,
): Promise<ConfigWriteDestination> {
  return pinnedHostedSecretDestination(client, readHostedConfigIdentity(env))
}
