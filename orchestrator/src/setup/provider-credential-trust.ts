// concern: provider-credential-trust setup facts
/** Gathers bounded hosted facts for the credential spaces provider-backed agents use. */

import { hostedApiFetch } from '../../../shared/bounded-fetch.ts'
import { ConfigClientError, configClient } from '../../../shared/config-client.ts'
import type {
  CredentialMachine,
  CredentialMachineTrustFacts,
} from '../../../shared/credential-machine-trust.ts'
import { readCredentialMachineTrustFactsOrUnchecked } from '../../../shared/credential-machine-trust-reader.ts'
import { machineKeyInfo, readMachineKey } from '../../../shared/machine-key-store.ts'
import { readRecordSessionToken } from '../../../shared/record-session.ts'
import {
  parseRecordSpaceMemberships,
  recordSpaceMembership,
} from '../../../shared/record-space-membership.ts'
import { requestedRecordWriteSpace } from '../../../shared/record-write-space.ts'
import type { Project } from '../project/projects.ts'
import { SETUP_COMMAND_TIMEOUT_MS } from './setup-mcp.ts'

type ProviderAgent = { enabled?: number | boolean; provider?: string | null }

export type GatherProviderCredentialTrustDependencies = {
  sessionToken: () => string | null | Promise<string | null>
  machine: () => CredentialMachine | null | Promise<CredentialMachine | null>
  client: () => ReturnType<typeof configClient>
}

const cause = (error: unknown) => (error instanceof Error ? error.message : String(error))
const unchecked = (spaces: readonly string[], reason: string): CredentialMachineTrustFacts[] =>
  spaces.map((space) => ({ status: 'could-not-check', space, reason }))

const dependencies: GatherProviderCredentialTrustDependencies = {
  sessionToken: readRecordSessionToken,
  machine: async () => {
    const pair = readMachineKey()
    return pair ? machineKeyInfo(pair) : null
  },
  client: () =>
    configClient(
      process.env,
      hostedApiFetch,
      undefined,
      AbortSignal.timeout(SETUP_COMMAND_TIMEOUT_MS),
    ),
}

/** Read each distinct provider credential space once; unsigned-in machines have no hosted fact. */
export async function gatherProviderCredentialTrustFacts(
  agents: readonly ProviderAgent[],
  projects: readonly Project[],
  deps: GatherProviderCredentialTrustDependencies = dependencies,
): Promise<CredentialMachineTrustFacts[]> {
  if (
    !agents.some(
      (agent) => agent.enabled !== false && agent.enabled !== 0 && agent.provider?.trim(),
    )
  )
    return []
  const declared = [
    ...new Set(projects.map((project) => project.settings.space?.trim()).filter(Boolean)),
  ] as string[]
  if (!declared.length) return []

  let token: string | null
  try {
    token = await deps.sessionToken()
  } catch (error) {
    return unchecked(declared, cause(error))
  }
  if (!token) return []

  let machine: CredentialMachine | null
  try {
    machine = await deps.machine()
  } catch (error) {
    return unchecked(declared, cause(error))
  }
  if (!machine) return unchecked(declared, 'machine key is not initialized')

  let client: ReturnType<typeof configClient>
  let memberships: ReturnType<typeof parseRecordSpaceMemberships>
  try {
    client = deps.client()
    memberships = parseRecordSpaceMemberships((await client.whoami()).memberships)
  } catch (error) {
    return unchecked(declared, cause(error))
  }

  return Promise.all(
    declared.map(async (declaredSpace): Promise<CredentialMachineTrustFacts> => {
      const membership = recordSpaceMembership(declaredSpace, memberships)
      if (!membership)
        return {
          status: 'could-not-check',
          space: declaredSpace,
          reason: 'the signed-in user is not a member of that space',
        }
      return readCredentialMachineTrustFactsOrUnchecked(client, {
        space: { kind: 'known', spaceId: membership.spaceId, slug: membership.slug },
        machine,
      })
    }),
  )
}

export type MembershipCredentialTrust =
  | { kind: 'signed-out' }
  | { kind: 'no-machine-key' }
  | { kind: 'unreadable'; reason: string }
  | { kind: 'facts'; facts: CredentialMachineTrustFacts[] }

/** A trusted machine still needs a data-key wrap to open the space; look only where the trust log says it is trusted. */
export async function withWrapState(
  client: ReturnType<typeof configClient>,
  spaceId: string,
  facts: CredentialMachineTrustFacts,
): Promise<CredentialMachineTrustFacts> {
  if (facts.status !== 'checked' || !facts.trusted || facts.revoked || facts.ownedByAnotherUser)
    return facts
  try {
    const current = await client.currentDataKey(facts.keyId, { destinationSpaceId: spaceId })
    return { ...facts, wrapped: current.wraps.length > 0 }
  } catch (error) {
    // No current data key at all means nothing is wrapped for this machine, which is the named condition, not an unreadable space.
    if (error instanceof ConfigClientError && error.status === 404)
      return { ...facts, wrapped: false }
    return { status: 'could-not-check', space: facts.space, reason: cause(error) }
  }
}

/** Read this machine's trust in every membership space of the signed-in account, not only declared ones. */
export async function gatherMembershipCredentialTrustFacts(
  deps: GatherProviderCredentialTrustDependencies = dependencies,
  requested?: string,
): Promise<MembershipCredentialTrust> {
  let token: string | null
  try {
    token = await deps.sessionToken()
  } catch (error) {
    return { kind: 'unreadable', reason: cause(error) }
  }
  if (!token) return { kind: 'signed-out' }

  let machine: CredentialMachine | null
  try {
    machine = await deps.machine()
  } catch (error) {
    return { kind: 'unreadable', reason: cause(error) }
  }
  if (!machine) return { kind: 'no-machine-key' }

  let client: ReturnType<typeof configClient>
  let memberships: ReturnType<typeof parseRecordSpaceMemberships>
  try {
    client = deps.client()
    memberships = parseRecordSpaceMemberships((await client.whoami()).memberships)
  } catch (error) {
    return { kind: 'unreadable', reason: cause(error) }
  }
  if (requested) {
    const selected = requestedRecordWriteSpace('space', null, requested, {
      memberships,
      declaredSpaces: {},
      personalSpaceId: null,
    })
    if ('remedy' in selected) throw new Error(selected.remedy)
    memberships = memberships.filter(({ spaceId }) => spaceId === selected.spaceId)
  }
  const facts = await Promise.all(
    memberships.map(async (membership) =>
      withWrapState(
        client,
        membership.spaceId,
        await readCredentialMachineTrustFactsOrUnchecked(client, {
          space: { kind: 'known', spaceId: membership.spaceId, slug: membership.slug },
          machine,
        }),
      ),
    ),
  )
  return { kind: 'facts', facts: facts.sort((a, b) => a.space.localeCompare(b.space)) }
}
