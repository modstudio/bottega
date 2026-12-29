// concern: machine-trust
/** Routes machine trust through the pinned-space service or a named-space service. */

import type { ConfigClient } from '../../../shared/config-client.ts'
import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import { readHostedConfigIdentity } from '../../../shared/hosted-config-space.ts'
import { machineTrust, machineTrustInSpace } from './machine-identity.ts'

export function trustUsesPinnedSpace(
  pinnedSpaceId: string | null,
  selectedSpaceId: string,
): boolean {
  return pinnedSpaceId === selectedSpaceId
}

export function machineTrustLines(added: number, keyId: string): string[] {
  return [...(added === 0 ? ['already trusted'] : []), keyId]
}

export async function trustMachine(
  keyId: string,
  publicKey: string,
  label: string,
  selected: { spaceId: string; slug: string },
  client: ConfigClient,
  env: ConfigEnvironment = process.env,
): Promise<{ added: number; warnings: string[] }> {
  if (trustUsesPinnedSpace(readHostedConfigIdentity(env)?.spaceId ?? null, selected.spaceId)) {
    return machineTrust(keyId, publicKey, label, selected, client, env)
  }
  return {
    added: await machineTrustInSpace(keyId, publicKey, label, selected, client, env),
    warnings: [],
  }
}
