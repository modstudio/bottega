// concern: retirement key selection and SSH entry disposition
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  parseRecordSpaceMemberships,
  type RecordSpaceMembership,
} from '../../../shared/record-space-membership.ts'
import { recordSpaceAccessDecision } from '../../../shared/record-space-request.ts'
import {
  deserializeSshHostEntry,
  type SerializedSshHostEntry,
} from '../../../shared/ssh-host-entry.ts'
import type { TrustState } from '../../../shared/trust-log.ts'
import type { MachineRetirementMatch } from '../record/machine-name-resolution.ts'
import { verifySshHostSignature } from './ssh-entry.ts'

export type RetirementSpace = { spaceId: string; slug: string; state: TrustState | null }
export type RetirementSpaces<T = RetirementSpace> = { personal: T; others: T[] }

/** The spaces whose trust this user can change. The personal one decides SSH access, so it stands apart. */
export function retirementSpaces(identity: {
  personalSpaceId?: string | null
  memberships?: unknown
}): RetirementSpaces<Omit<RetirementSpace, 'state'>> {
  const id = identity.personalSpaceId
  if (!id) throw new Error('record session has no personal space')
  const memberships = parseRecordSpaceMemberships(identity.memberships)
  const space = ({ spaceId, slug }: RecordSpaceMembership) => ({ spaceId, slug })
  const personal = memberships.find(({ spaceId }) => spaceId === id)
  return {
    personal: personal ? space(personal) : { spaceId: id, slug: id },
    others: memberships
      .filter(
        ({ spaceId }) =>
          spaceId !== id && recordSpaceAccessDecision('write', spaceId, memberships).allowed,
      )
      .map(space),
  }
}

export function uniqueRetirementTarget(
  target: string,
  matches: readonly MachineRetirementMatch[],
): MachineRetirementMatch {
  if (!matches.length) throw new Error(`unknown machine ${target}`)
  if (matches.length > 1)
    throw new Error(
      `machine name ${target} is ambiguous. Retry with one of these UUIDs: ${matches.map(({ id }) => id).join(', ')}`,
    )
  return matches[0]!
}

export function heldKey(space: RetirementSpace, keyId: string): boolean {
  return Boolean(space.state?.keys.has(keyId) || space.state?.revoked.has(keyId))
}

function verifies(host: SerializedSshHostEntry, signingKey: Uint8Array | undefined): boolean {
  return Boolean(signingKey && verifySshHostSignature(deserializeSshHostEntry(host), signingKey))
}

export function retirementKey(input: {
  ownKey: string
  explicit?: string
  target?: SerializedSshHostEntry
  entries: readonly SerializedSshHostEntry[]
  spaces: RetirementSpaces
}): string {
  const { ownKey, explicit, target, entries } = input
  const personal = input.spaces.personal.state
  const spaces = [input.spaces.personal, ...input.spaces.others]
  if (explicit !== undefined) {
    if (explicit === ownKey) throw new Error('cannot revoke this machine’s own key')
    if (!spaces.some((space) => heldKey(space, explicit)))
      throw new Error(`key ${explicit} is absent from the verified trust logs. Check --key`)
    return explicit
  }
  if (!target) throw new Error('no target SSH entry')
  const { signer } = target
  const signingKey = personal?.keys.get(signer)?.signingPublicKey ?? personal?.revoked.get(signer)
  const shared = entries.some(
    (entry) => entry.machineId && entry.id !== target.id && entry.signer === signer,
  )
  if (signer !== ownKey && !shared && verifies(target, signingKey)) return signer
  const keys = new Map(spaces.flatMap((space) => [...(space.state?.keys ?? [])]))
  const choices = [...keys].map(([id, { label }]) => {
    const names = entries.filter((entry) => entry.signer === id).map((entry) => entry.name)
    return `${id} (${label}) ${names.join(', ') || 'no entries'}`
  })
  throw new Error(
    `cannot infer the retirement key. Pass --key <keyId> from the verified trust logs:\n${choices.join('\n')}`,
  )
}

function revokedEntryNotice(entry: SerializedSshHostEntry): string {
  if (entry.machineId)
    return `${entry.name} was signed by a revoked key. Republish on that machine with ${PLATFORM_SLUG} machine update.`
  const logins = entry.logins.map(({ user }) => `${user}@${entry.name}`).join(', ')
  return `Server ${entry.name} (${logins}) was signed by a revoked key. No machine uses this entry. Recover it manually.`
}

export function retirementEntries(
  entries: readonly SerializedSshHostEntry[],
  targetId: string,
  keyId: string,
  personal: TrustState | null,
) {
  const replacements: SerializedSshHostEntry[] = []
  const notices: string[] = []
  for (const entry of entries) {
    if (entry.machineId === targetId || entry.signer !== keyId) continue
    if (personal?.revoked.has(keyId)) notices.push(revokedEntryNotice(entry))
    else if (verifies(entry, personal?.keys.get(keyId)?.signingPublicKey)) replacements.push(entry)
    else
      notices.push(
        `Left SSH entry ${entry.name} in place because its signature could not be verified.`,
      )
  }
  return { replacements, notices }
}
