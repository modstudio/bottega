import type { ConfigClient } from '../../../shared/config-client.ts'
import { recordSpaceOwnerRequiredRemedy } from '../../../shared/record-remedies.ts'
import { parseRecordSpaceMemberships } from '../../../shared/record-space-membership.ts'
import { requireRequestedRecordSpace } from '../../../shared/record-write-space.ts'

export async function machineCommandSpace(
  verb: string,
  client: ConfigClient,
  requested: string | undefined,
): Promise<{ spaceId: string; slug: string }> {
  if (!requested) throw new Error(recordSpaceOwnerRequiredRemedy(verb, []))
  return resolveMachineSpace(requested, await client.whoami())
}

function resolveMachineSpace(
  requested: string,
  identity: Awaited<ReturnType<ConfigClient['whoami']>>,
): { spaceId: string; slug: string } {
  return requireRequestedRecordSpace(requested, parseRecordSpaceMemberships(identity.memberships))
}

export async function machineCredentialSpace(client: ConfigClient, requested: string) {
  const identity = await client.whoami()
  const selected = resolveMachineSpace(requested, identity)
  if (identity.capabilities?.machineCredentialSpace !== true)
    throw new Error('the record server must be updated to support named-space machine credentials')
  return selected
}
