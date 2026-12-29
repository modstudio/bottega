import {
  RECORD_PERSONAL_SPACE_REMEDY,
  recordSpaceMembershipRefusal,
  undeclaredProjectSpaceRefusal,
} from './record-remedies.ts'
import { type RecordSpaceMembership, recordSpaceMembership } from './record-space-membership.ts'

export type RecordWriteOwner =
  | { kind: 'project'; name: string }
  | { kind: 'task'; projectName: string }
  | { kind: 'session'; checkoutProject: string | null }
  | { kind: 'personal' }
  | { kind: 'space'; value: string | null }

export type RecordWriteSpaceFacts = {
  declaredSpaces: Readonly<Record<string, string | null | undefined>>
  personalSpaceId: string | null
  memberships: readonly RecordSpaceMembership[]
}

export type ProjectWriteSpaceRefusal = 'undeclared-project' | 'declared-space-not-member'

type RecordWriteSpaceRefusal =
  | ProjectWriteSpaceRefusal
  | 'no-owner'
  | 'personal-space-not-provisioned'
  | 'space-owner-without-value'

export type RecordWriteSpaceDecision =
  | { spaceId: string }
  | { refused: RecordWriteSpaceRefusal; remedy: string }

export type ProjectWriteSpaceDecision =
  | { spaceId: string }
  | { refused: ProjectWriteSpaceRefusal; remedy: string }

export function recordWriteSpace(
  owner: RecordWriteOwner | null,
  facts: RecordWriteSpaceFacts,
): RecordWriteSpaceDecision {
  if (!owner) return { refused: 'no-owner', remedy: 'name the write owner, then retry' }
  if (owner.kind === 'space') {
    return owner.value
      ? { spaceId: owner.value }
      : { refused: 'space-owner-without-value', remedy: 'retry with --space <slug>' }
  }
  if (owner.kind === 'project') return projectWriteSpace(owner.name, facts)
  if (owner.kind === 'task') return projectWriteSpace(owner.projectName, facts)
  if (owner.kind === 'session' && owner.checkoutProject) {
    return projectWriteSpace(owner.checkoutProject, facts)
  }
  return facts.personalSpaceId
    ? { spaceId: facts.personalSpaceId }
    : {
        refused: 'personal-space-not-provisioned',
        remedy: RECORD_PERSONAL_SPACE_REMEDY,
      }
}

/** The project arm of the decision, typed so project adapters see only project refusals. */
export function projectWriteSpace(
  project: string,
  facts: Pick<RecordWriteSpaceFacts, 'declaredSpaces' | 'memberships'>,
): ProjectWriteSpaceDecision {
  const declared = facts.declaredSpaces[project]?.trim()
  if (!declared) {
    return { refused: 'undeclared-project', remedy: undeclaredProjectSpaceRefusal(project) }
  }
  const membership = recordSpaceMembership(declared, facts.memberships)
  return membership
    ? { spaceId: membership.spaceId }
    : { refused: 'declared-space-not-member', remedy: recordSpaceMembershipRefusal(declared) }
}

/** Decide an explicit selection using the same owner facts as existing record writes. */
export function requestedRecordWriteSpace(
  owner: RecordWriteOwner | null,
  requested: string | undefined,
  facts: RecordWriteSpaceFacts,
): { spaceId: string; slug?: string } | { remedy: string } {
  const ownerDecision = owner ? recordWriteSpace(owner, facts) : undefined
  if (ownerDecision && 'refused' in ownerDecision) return ownerDecision
  if (!requested) return ownerDecision ?? recordWriteSpace(owner, facts)
  const selected = recordSpaceMembership(requested, facts.memberships)
  if (ownerDecision && ownerDecision.spaceId !== selected?.spaceId) {
    const slug = recordSpaceMembership(ownerDecision.spaceId, facts.memberships)?.slug
    const expected = slug ?? ownerDecision.spaceId
    return { remedy: `the owner belongs to space ${expected}; retry with --space ${expected}` }
  }
  if (!selected) return { remedy: recordSpaceMembershipRefusal(requested) }
  return { spaceId: selected.spaceId, slug: selected.slug }
}

type CommandSpaceOwner = Extract<RecordWriteOwner, { kind: 'project' | 'task' | 'space' }>

/** Apply the space decision to membership facts already loaded by the caller. */
export function requireRequestedRecordSpace(
  requested: string,
  memberships: readonly RecordSpaceMembership[],
  owner: CommandSpaceOwner | null = null,
  declaredSpaces: RecordWriteSpaceFacts['declaredSpaces'] = {},
): { spaceId: string; slug: string } {
  const normalizedOwner =
    owner?.kind === 'space' && owner.value
      ? { ...owner, value: recordSpaceMembership(owner.value, memberships)?.spaceId ?? owner.value }
      : owner
  const selected = requestedRecordWriteSpace(normalizedOwner, requested, {
    memberships,
    declaredSpaces,
    personalSpaceId: null,
  })
  if ('remedy' in selected) throw new Error(selected.remedy)
  return { spaceId: selected.spaceId, slug: selected.slug ?? selected.spaceId }
}

/** Check an explicitly selected space against the owner, without loading a default. */
export async function checkRequestedRecordSpaceOwner(
  requested: string | undefined,
  owner: CommandSpaceOwner,
  loadMemberships: () => Promise<readonly RecordSpaceMembership[]>,
  declaredSpaces?: RecordWriteSpaceFacts['declaredSpaces'],
): Promise<void> {
  if (requested === undefined) return
  requireRequestedRecordSpace(requested, await loadMemberships(), owner, declaredSpaces)
}

/** Find registered projects whose declared space resolves to the selected membership. */
export function commandProjectsInSpace(
  projects: readonly { name: string; space: string | null | undefined }[],
  memberships: readonly RecordSpaceMembership[],
  spaceId: string,
): Set<string> {
  return new Set(
    projects
      .filter(({ space }) => recordSpaceMembership(space ?? '', memberships)?.spaceId === spaceId)
      .map(({ name }) => name),
  )
}
