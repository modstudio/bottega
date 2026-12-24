// concern: record-space
/** Owns record membership and active-space changes. Must not know CLI presentation. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { ModerationHideReason } from '../../../shared/moderation-hide-reason.ts'
import { hasRecordIdShape } from '../../../shared/record-id.ts'
import { recordSpaceMembership } from '../../../shared/record-space-membership.ts'
import { activeSpaceInvariant } from './active-space-invariant.ts'
import type { MachineNamePair } from './machine-name.ts'
import { claimCurrentMachineNames } from './machine-name-command.ts'
import { type RecordApiClient, recordApiClient } from './record-api-client.ts'
import type { RecordIdentity } from './record-auth.ts'
import type { HiddenRow } from './record-moderation-hide.ts'
import { cachedSignedInRecordUser } from './record-session.ts'
import type { RecordSpaceAgent } from './record-space-agents.ts'
import { TRIAL_IDENTIFIER_PREFIX, TRIAL_SPACE_MARKER_KEY } from './record-trial-space.ts'
import { currentRecordWriteDecision } from './record-write-authority.ts'

const RECORD_SPACE_ROLES = ['member', 'admin', 'owner'] as const
export type RecordSpaceRole = (typeof RECORD_SPACE_ROLES)[number]

export type RecordMembership = {
  spaceId: string
  name: string
  slug: string
  role: string
  permission: string
}

export type HostedActiveSpace = {
  id: string | null
  slug: string | null
}

export type CreatedRecordSpace = { id: string; slug: string }

export async function readRegisteredMachineNames(
  client: Pick<RecordApiClient, 'listMachineNames'> = recordApiClient(),
): Promise<string[]> {
  if (!client.listMachineNames)
    throw new Error('hosted record does not support machine name listing')
  const names: string[] = []
  let cursor: string | undefined
  do {
    const page = await client.listMachineNames(cursor)
    names.push(...page.names)
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  return names
}

export type ActiveSpaceAgentDeclarations =
  | { kind: 'local-only' }
  | { kind: 'read'; space: { id: string; slug: string }; agents: RecordSpaceAgent[] }
  | {
      kind: 'unreadable'
      cause: 'signed out' | 'no active space' | 'unreachable'
      detail?: string
    }

/** Read the active hosted space's declarations without making local-only setup contact the record. */
export async function readActiveSpaceAgentDeclarations(
  client?: Pick<RecordApiClient, 'whoami' | 'listSpaceAgents'>,
  seams: {
    localOnly?: () => boolean
    signedIn?: () => boolean
  } = {},
): Promise<ActiveSpaceAgentDeclarations> {
  const localOnly =
    seams.localOnly ?? (() => currentRecordWriteDecision().verdict === 'local-authoritative')
  try {
    if (localOnly()) return { kind: 'local-only' }
    const signedIn = seams.signedIn ?? (() => cachedSignedInRecordUser() !== null)
    if (!signedIn()) return { kind: 'unreadable', cause: 'signed out' }
    const hostedClient = client ?? recordApiClient()
    const identity = await hostedClient.whoami()
    if (!identity.activeSpaceId) return { kind: 'unreadable', cause: 'no active space' }
    const membership = identity.memberships.find(
      (candidate) => String(candidate.space_id) === identity.activeSpaceId,
    )
    if (!membership) return { kind: 'unreadable', cause: 'no active space' }
    return {
      kind: 'read',
      space: { id: identity.activeSpaceId, slug: String(membership.slug) },
      agents: await hostedClient.listSpaceAgents({ destinationSpaceId: identity.activeSpaceId }),
    }
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'status' in error && error.status === 401) {
      return { kind: 'unreadable', cause: 'signed out' }
    }
    return {
      kind: 'unreadable',
      cause: 'unreachable',
      detail: error instanceof Error ? error.message : String(error),
    }
  }
}

export function recordSpaceRole(value: string): RecordSpaceRole {
  if (value === 'member' || value === 'admin' || value === 'owner') return value
  throw new Error('record invitation role must be member, admin, or owner')
}

function resolveRecordSpace(
  value: string,
  memberships: readonly RecordMembership[],
): RecordMembership {
  const match = recordSpaceMembership(value, memberships)
  if (match) return match
  const slugs =
    memberships
      .map((membership) => membership.slug)
      .sort()
      .join(', ') || '(none)'
  throw new Error(
    `record space ${value} is not one of the user's memberships; available slugs: ${slugs}`,
  )
}

export function recordMembershipsFromIdentity(identity: RecordIdentity): {
  activeSpaceId: string | null
  memberships: RecordMembership[]
} {
  return {
    activeSpaceId: identity.activeSpaceId,
    memberships: identity.memberships
      .map((row) => ({
        spaceId: String(row.space_id),
        name: String(row.name),
        slug: String(row.slug),
        role: String(row.role),
        permission: String(row.permission),
      }))
      .sort((left, right) => left.slug.localeCompare(right.slug)),
  }
}

export async function listRecordSpaceConfigAccess(
  destinationSpaceId?: string,
  client: Pick<RecordApiClient, 'listConfigAccess'> = recordApiClient(),
) {
  return (await client.listConfigAccess(destinationSpaceId)).items
}

export async function grantRecordSpaceConfigAccess(
  email: string,
  destinationSpaceId: string,
  client: Pick<RecordApiClient, 'grantConfigAccess'> = recordApiClient(),
): Promise<void> {
  await client.grantConfigAccess(email, destinationSpaceId)
}

export async function withdrawRecordSpaceConfigAccess(
  email: string,
  destinationSpaceId: string,
  client: Pick<RecordApiClient, 'withdrawConfigAccess'> = recordApiClient(),
) {
  return client.withdrawConfigAccess(email, destinationSpaceId)
}

export async function showRecordSpaceOutsideIntake(
  client: Pick<RecordApiClient, 'showOutsideIntake'> = recordApiClient(),
) {
  return (await client.showOutsideIntake()).intake
}

export async function setRecordSpaceOutsideIntake(
  project: string,
  destinationSpaceId: string,
  client: Pick<RecordApiClient, 'setOutsideIntake'> = recordApiClient(),
) {
  return (await client.setOutsideIntake(project, destinationSpaceId)).intake
}

export async function pauseRecordSpaceOutsideIntake(
  hours: number,
  destinationSpaceId: string,
  client: Pick<RecordApiClient, 'pauseOutsideIntake'> = recordApiClient(),
) {
  return (await client.pauseOutsideIntake(hours, destinationSpaceId)).intake
}

export async function resumeRecordSpaceOutsideIntake(
  destinationSpaceId: string,
  client: Pick<RecordApiClient, 'resumeOutsideIntake'> = recordApiClient(),
) {
  return (await client.resumeOutsideIntake(destinationSpaceId)).intake
}

export async function listRecordSpaceOutsideBlocks(
  client: Pick<RecordApiClient, 'listOutsideBlocks'> = recordApiClient(),
) {
  return (await client.listOutsideBlocks()).blocks
}

export async function blockRecordSpaceOutsideAuthor(
  input: { message?: string; note?: string; hours?: number },
  destinationSpaceId: string,
  client: Pick<RecordApiClient, 'blockOutsideAuthor'> = recordApiClient(),
) {
  return (await client.blockOutsideAuthor(input, destinationSpaceId)).block
}

export async function unblockRecordSpaceOutsideAuthor(
  userId: string,
  destinationSpaceId: string,
  client: Pick<RecordApiClient, 'unblockOutsideAuthor'> = recordApiClient(),
): Promise<void> {
  await client.unblockOutsideAuthor(userId, destinationSpaceId)
}

export async function hideRecordSpaceRow(
  input: { message?: string; note?: string; reason: ModerationHideReason },
  destinationSpaceId: string,
  client: Pick<RecordApiClient, 'hideRow'> = recordApiClient(),
): Promise<HiddenRow> {
  return (await client.hideRow(input, destinationSpaceId)).hidden
}

export async function unhideRecordSpaceRow(
  input: { message?: string; note?: string },
  destinationSpaceId: string,
  client: Pick<RecordApiClient, 'unhideRow'> = recordApiClient(),
): Promise<void> {
  await client.unhideRow(input, destinationSpaceId)
}

export async function listRecordSpaceHiddenRows(
  client: Pick<RecordApiClient, 'listHidden'> = recordApiClient(),
): Promise<HiddenRow[]> {
  return (await client.listHidden()).hidden
}

export async function recordMemberships(
  client: Pick<RecordApiClient, 'whoami'> = recordApiClient(),
): Promise<{ activeSpaceId: string | null; memberships: RecordMembership[] }> {
  return recordMembershipsFromIdentity(await client.whoami())
}

export async function requireRecordSpaceMembership(
  value: string,
  client: Pick<RecordApiClient, 'whoami'> = recordApiClient(),
): Promise<RecordMembership> {
  const listed = await recordMemberships(client)
  try {
    return resolveRecordSpace(value, listed.memberships)
  } catch {
    throw new Error(
      `record space ${value} is not one of the signed-in user's memberships; join it first with an invitation, then retry`,
    )
  }
}

export async function switchRecordSpace(
  value: string,
  client: Pick<RecordApiClient, 'whoami' | 'setActiveOrganization'> = recordApiClient(),
  names?: MachineNamePair,
): Promise<RecordMembership> {
  const listed = await recordMemberships(client)
  const selected = resolveRecordSpace(value, listed.memberships)
  const active = await setAndVerifyActiveRecordSpace(selected.spaceId, client)
  if (names) await claimCurrentMachineNames(names)
  return active
}

/** The only client-side active-space setter; success means whoami proved the write. */
async function setAndVerifyActiveRecordSpace(
  organizationId: string,
  client: Pick<RecordApiClient, 'whoami' | 'setActiveOrganization'> = recordApiClient(),
): Promise<RecordMembership> {
  await client.setActiveOrganization({ organizationId })
  const reread = await recordMemberships(client)
  const decision = activeSpaceInvariant({
    ...reread,
    intendedSpaceId: organizationId,
  })
  if (!decision.holds) throw new Error(decision.message)
  if (!decision.active) throw new Error(`active space none; intended space ${organizationId}`)
  return decision.active
}

export function refuseDuplicateRecordSpaceSlug(
  slug: string,
  memberships: readonly RecordMembership[],
): void {
  if (hasRecordIdShape(slug.trim())) {
    throw new Error(
      `record space slug ${slug} is shaped like a record id and would make space selection ambiguous; choose a non-UUID slug`,
    )
  }
  const duplicate = memberships.find((membership) => membership.slug === slug)
  if (duplicate) throw new Error(`record space slug ${slug} already exists: ${duplicate.spaceId}`)
}

function hostedActiveSpace(
  activeSpaceId: string | null,
  memberships: readonly RecordMembership[],
): HostedActiveSpace {
  return {
    id: activeSpaceId,
    slug: memberships.find(({ spaceId }) => spaceId === activeSpaceId)?.slug ?? null,
  }
}

export function recordSpaceCreateReport(
  before: HostedActiveSpace,
  after: HostedActiveSpace,
  created: CreatedRecordSpace,
): string[] {
  const beforeName = before.slug ?? before.id ?? 'none'
  const afterName = after.slug ?? after.id ?? 'none'
  const createdNotActive = [
    `created space ${created.slug} is not active`,
    `switch to it: ${PLATFORM_SLUG} record space switch ${created.slug}`,
  ]
  if (before.id === after.id) {
    const lines = [`active record space unchanged: ${afterName}`]
    if (after.id !== created.id) lines.push(...createdNotActive)
    return lines
  }
  if (after.id === created.id && before.id === null) {
    return [`active record space is now ${afterName}`]
  }
  const lines = [
    `active record space switched from ${beforeName} to ${afterName} for every lane on this machine`,
  ]
  if (before.id !== null) {
    lines.push(`switch back: ${PLATFORM_SLUG} record space switch ${beforeName}`)
  }
  if (after.id !== created.id) lines.push(...createdNotActive)
  return lines
}

export async function createRecordSpace(
  name: string,
  slug: string,
  client: Pick<RecordApiClient, 'whoami' | 'createOrganization'> = recordApiClient(),
  trial = false,
): Promise<
  {
    before: HostedActiveSpace
    after: HostedActiveSpace
  } & CreatedRecordSpace
> {
  if (!name.trim()) throw new Error('record space name must be non-empty')
  if (!slug.trim()) throw new Error('record space slug must be non-empty')
  if (trial && !slug.startsWith(TRIAL_IDENTIFIER_PREFIX))
    throw new Error(
      'record space create --trial requires a slug starting with trial-; change the slug and retry',
    )
  const listed = await recordMemberships(client)
  refuseDuplicateRecordSpaceSlug(slug, listed.memberships)
  const before = hostedActiveSpace(listed.activeSpaceId, listed.memberships)
  const created = await client.createOrganization({
    name,
    slug,
    ...(trial
      ? {
          metadata: {
            [TRIAL_SPACE_MARKER_KEY]: {
              createdByUserId: (await client.whoami()).user.id,
              createdAt: new Date().toISOString(),
            },
          },
        }
      : {}),
  })
  const afterIdentity = await recordMemberships(client)
  return {
    ...created,
    before,
    after: hostedActiveSpace(afterIdentity.activeSpaceId, afterIdentity.memberships),
  }
}

export async function deleteTrialSpace(
  slug: string,
  client: Pick<RecordApiClient, 'deleteTrialSpace'> = recordApiClient(),
) {
  return client.deleteTrialSpace(slug)
}

export async function deleteSpace(
  slug: string,
  confirmation: string,
  client: Pick<RecordApiClient, 'deleteSpace'> = recordApiClient(),
) {
  return client.deleteSpace(slug, confirmation)
}

export async function inviteToRecordSpace(
  email: string,
  role: RecordSpaceRole,
  destinationSpaceId: string,
  client: Pick<RecordApiClient, 'inviteMember'> = recordApiClient(),
): Promise<string> {
  const invitation = await client.inviteMember({
    email,
    role,
    organizationId: destinationSpaceId,
  })
  return invitation.id
}

export async function removeRecordSpaceMember(
  email: string,
  destinationSpaceId: string,
  client: Pick<RecordApiClient, 'removeMember'> = recordApiClient(),
): Promise<void> {
  await client.removeMember({ email, organizationId: destinationSpaceId })
}

export async function pendingRecordInvitations(
  client: Pick<RecordApiClient, 'listInvitations'> = recordApiClient(),
) {
  return client.listInvitations()
}

export async function acceptRecordInvitation(
  invitationId: string,
  client: Pick<RecordApiClient, 'acceptInvitation' | 'whoami'> = recordApiClient(),
  names?: MachineNamePair,
): Promise<string> {
  await client.acceptInvitation(invitationId)
  const reread = await recordMemberships(client)
  const decision = activeSpaceInvariant(reread)
  if (!decision.holds) throw new Error(decision.message)
  if (names) await claimCurrentMachineNames(names)
  return decision.active?.spaceId ?? 'none'
}
