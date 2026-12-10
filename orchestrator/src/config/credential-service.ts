// concern: credential-service
/** Seals and addresses typed credentials without exposing plaintext to the hosted record. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { ConfigClientError, configClient } from '../../../shared/config-client.ts'
import {
  CREDENTIAL_ENVIRONMENTS,
  type CredentialEnvironment,
  type CredentialIdentity,
  type CredentialMode,
  type CredentialPayer,
} from '../../../shared/credential.ts'
import {
  type CredentialResolutionAddress,
  isAccountCredentialRow,
  listCredentials as listHostedCredentials,
  resolveActiveSpaceCredentialValue,
  resolveHostedCredential,
  resolveHostedCredentialValue,
} from '../../../shared/credential-value.ts'
import type { OperatorCredentialIdentity } from '../../../shared/operator-credentials.ts'
import { recordSpaceMembershipRefusal } from '../../../shared/record-remedies.ts'
import {
  parseRecordSpaceMemberships,
  recordSpaceMembership,
} from '../../../shared/record-space-membership.ts'
import { renderRefusal, uncodedRefusal } from '../../../shared/refusal.ts'
import type { Project } from '../project/projects.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'
import { personalConfigWriteDestination } from './config-service.ts'

export type CredentialAddress = CredentialResolutionAddress & {
  payer: CredentialPayer
  account?: boolean
  reachSpaceIds?: string[] | null
}
export type ProjectCredentialTarget = Pick<Project, 'name' | 'settings'> & {
  recordId: string | null
}
export type ProjectCredentialBinding = Pick<
  CredentialAddress,
  'projectId' | 'projectName' | 'spaceName' | 'destinationSpaceId'
>

export type OptionalCredentialResolution =
  | { state: 'absent' }
  | { state: 'resolved'; value: string }
export type CredentialLookupIdentity = Pick<CredentialIdentity, 'provider' | 'name' | 'type'>
export type OptionalCredentialResolver = (
  identity: CredentialLookupIdentity,
  project?: ProjectCredentialTarget | null,
) => Promise<OptionalCredentialResolution>

type HostedCredentialValueResult = Awaited<ReturnType<typeof resolveHostedCredentialValue>>

/** Purely map a hosted outcome into optional resolution; every non-absence error is rethrown. */
export function optionalCredentialResolutionDecision(
  outcome:
    | { kind: 'result'; result: HostedCredentialValueResult }
    | { kind: 'error'; error: unknown },
): OptionalCredentialResolution {
  if (outcome.kind === 'error') {
    if (outcome.error instanceof ConfigClientError && outcome.error.reason === 'not-configured')
      return { state: 'absent' }
    throw outcome.error
  }
  return outcome.result.kind === 'refused'
    ? { state: 'absent' }
    : { state: 'resolved', value: outcome.result.value }
}

/** Resolve an optional typed credential for a project or the active space. */
export async function resolveOptionalCredential(
  identity: CredentialLookupIdentity,
  project?: ProjectCredentialTarget | null,
  client = configClient(),
): Promise<OptionalCredentialResolution> {
  try {
    const result = project
      ? await resolveHostedCredentialValue(
          { ...(await projectCredentialAddress(project, identity.provider, client)), ...identity },
          client,
        )
      : await resolveActiveSpaceCredentialValue(
          { ...identity, mode: 'default', environment: 'local' },
          client,
        )
    return optionalCredentialResolutionDecision({ kind: 'result', result })
  } catch (error) {
    return optionalCredentialResolutionDecision({ kind: 'error', error })
  }
}

export function projectRecordIdentityRefusal(project: string): string {
  return renderRefusal(
    uncodedRefusal(`project ${project} has no hosted record identity`, {
      kind: 'command',
      argv: [PLATFORM_SLUG, 'project', 'push'],
    }),
  )
}

export function providerProjectRequiredRefusal(): string {
  return renderRefusal(
    uncodedRefusal('provider-backed agent requires a registered project', {
      kind: 'edit',
      text: 'run the command from a registered project',
    }),
  )
}

/** Resolve the project and record-space identity shared by every project-bound command. */
export async function projectCredentialBinding(
  project: ProjectCredentialTarget,
  client?: ReturnType<typeof configClient>,
): Promise<ProjectCredentialBinding> {
  if (!project.recordId) throw new Error(projectRecordIdentityRefusal(project.name))
  const selectedClient = client ?? configClient()
  const who = await selectedClient.whoami()
  const destinationSpaceId = await requireProjectRecordDestination(project.name, project.settings, {
    whoami: async () => who,
  })
  const membership = recordSpaceMembership(
    destinationSpaceId,
    parseRecordSpaceMemberships(who.memberships),
  )
  if (!membership) throw new Error(recordSpaceMembershipRefusal(destinationSpaceId))
  return {
    projectId: project.recordId,
    projectName: project.name,
    spaceName: membership.slug,
    destinationSpaceId,
  }
}

export async function accountCredentialBinding(
  client = configClient(),
): Promise<ProjectCredentialBinding> {
  const { destinationSpaceId } = await personalConfigWriteDestination(client)
  const who = await client.whoami()
  const membership = recordSpaceMembership(
    destinationSpaceId,
    parseRecordSpaceMemberships(who.memberships),
  )
  if (!membership) throw new Error(recordSpaceMembershipRefusal(destinationSpaceId))
  return {
    projectId: null,
    projectName: undefined,
    spaceName: membership.slug,
    destinationSpaceId,
  }
}

/** Parse the account-reach selector shared by credential and config writes. */
export async function parseCredentialReach(
  value: string,
  client = configClient(),
): Promise<string[] | null> {
  if (value === 'all') return null
  const slugs = value.split(',').filter(Boolean)
  if (slugs.length === 0) throw new Error('reach must be all or a comma-separated space slug list')
  const memberships = parseRecordSpaceMemberships((await client.whoami()).memberships)
  const ids: string[] = []
  for (const slug of slugs) {
    const membership = recordSpaceMembership(slug, memberships)
    if (!membership) {
      const valid = memberships
        .map((item) => item.slug)
        .sort()
        .join(', ')
      throw new Error(`unknown reach space ${slug}; choose one of: ${valid || '(none)'}`)
    }
    if (!ids.includes(membership.spaceId)) ids.push(membership.spaceId)
  }
  return ids
}

/** Build the one canonical credential address used by project-bound consumers. */
export async function projectCredentialAddress(
  project: ProjectCredentialTarget,
  provider: string,
  client?: ReturnType<typeof configClient>,
): Promise<CredentialAddress> {
  return {
    provider,
    name: null,
    type: 'api-key',
    mode: 'default',
    environment: 'local',
    payer: 'personal',
    ...(await projectCredentialBinding(project, client)),
  }
}

/** Apply an operator identity while retaining every project credential binding and default. */
export function operatorProjectCredentialAddress(
  address: CredentialAddress,
  identity: OperatorCredentialIdentity,
): CredentialAddress {
  return { ...address, ...identity }
}

export async function listCredentials(
  spaceId: string,
  filters: {
    mode?: CredentialMode
    environment?: CredentialEnvironment
    projectId?: string
    account?: boolean
  } = {},
  client = configClient(),
) {
  const environments = filters.environment ? [filters.environment] : CREDENTIAL_ENVIRONMENTS
  return (await listHostedCredentials(spaceId, client, environments)).filter(
    (row) =>
      (filters.mode === undefined || row.mode === filters.mode) &&
      (filters.projectId === undefined || row.projectId === filters.projectId) &&
      (!filters.account || isAccountCredentialRow(row)),
  )
}

function requireProjectCredentialAddress(
  address: CredentialAddress,
): asserts address is CredentialAddress & { projectId: string; projectName: string } {
  if (!address.projectId || !address.projectName)
    throw new Error('credential value resolution requires a project binding')
}

/** Resolve one project credential and retain the selected hosted row without matching it again. */
async function resolveProjectCredential(address: CredentialAddress, client = configClient()) {
  requireProjectCredentialAddress(address)
  const result = await resolveHostedCredential(address, client)
  if (result.kind === 'refused') throw new Error(result.refusal)
  return result
}

/** Resolve and open one project credential; plaintext exists only in the returned memory value. */
export async function resolveCredentialValue(address: CredentialAddress, client = configClient()) {
  requireProjectCredentialAddress(address)
  const result = await resolveHostedCredentialValue(address, client)
  if (result.kind === 'refused') throw new Error(result.refusal)
  return result
}

/** Resolve and open one project-bound operator credential; `refused` is the missing case. */
export async function resolveProjectOperatorCredential(
  project: ProjectCredentialTarget,
  identity: OperatorCredentialIdentity,
  client = configClient(),
): Promise<string | undefined> {
  const address = operatorProjectCredentialAddress(
    await projectCredentialAddress(project, identity.provider, client),
    identity,
  )
  requireProjectCredentialAddress(address)
  const result = await resolveHostedCredentialValue(address, client)
  return result.kind === 'refused' ? undefined : result.value
}

/** Observe whether metadata contains a default local credential usable by one project. */
export async function projectHasCredential(
  project: ProjectCredentialTarget,
  identity: OperatorCredentialIdentity,
  client = configClient(),
): Promise<boolean> {
  const address = operatorProjectCredentialAddress(
    await projectCredentialAddress(project, identity.provider, client),
    identity,
  )
  return (await resolveHostedCredential(address, client)).kind === 'resolved'
}

/** Gather one metadata-only routing fact for each distinct provider. */
export async function projectCredentialRouteFacts(
  project: ProjectCredentialTarget | null,
  providers: Iterable<string>,
  client?: ReturnType<typeof configClient>,
) {
  const distinctProviders = [...new Set(providers)]
  if (!distinctProviders.length) return new Map()
  const selectedClient = client ?? configClient()
  const entries = await Promise.all(
    distinctProviders.map(async (provider) => {
      try {
        if (!project) throw new Error(providerProjectRequiredRefusal())
        const address = await projectCredentialAddress(project, provider, selectedClient)
        await resolveProjectCredential(address, selectedClient)
        return [provider, { status: 'resolved' as const }] as const
      } catch (error) {
        return [
          provider,
          error instanceof ConfigClientError
            ? { status: 'unknown' as const }
            : { status: 'refused' as const, refusal: String((error as Error)?.message ?? error) },
        ] as const
      }
    }),
  )
  return new Map<string, (typeof entries)[number][1]>(entries)
}
