// concern: signed SSH host entry policy
/** Pure signed-entry encoding, signature verification, rollback protection, and collision policy. */

import { ed25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { encode } from 'cbor2'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { TrustState } from '../../../shared/trust-log.ts'

export type SshAddress = { network: string; host: string; port: number }
export type SshLogin = {
  kind: typeof PLATFORM_SLUG | 'external'
  user: string
  default: boolean
  allowedMachineIds: string[] | 'all'
  approval: 'none' | 'ask'
}
export type UnsignedSshHostEntry = {
  id: string
  spaceId: string
  machineId: string | null
  name: string
  addresses: SshAddress[]
  logins: SshLogin[]
  sshPublicKey: string
  hostKey: string
  tunnelPublicKeys: string[]
  wakeProvider: string | null
  signer: string
  signedAt: number
}
export type SignedSshHostEntry = UnsignedSshHostEntry & { signature: Uint8Array }

export type RememberedSshHost = { signedAt: number; contentHash: string }
type SshEntryRefusal =
  | 'no-verified-trust-log'
  | 'signer-not-trusted'
  | 'invalid-signature'
  | 'older-entry'
  | 'same-time-different-content'
  | 'name-collision'

export type SshEntryDecision =
  | { accepted: true; remembered: RememberedSshHost }
  | { accepted: false; reason: SshEntryRefusal }

const SSH_ENTRY_DOMAIN = `${PLATFORM_SLUG}:ssh-host-entry`
const SSH_ENTRY_VERSION = 1
const dcbor = { dcbor: true, rejectDuplicateKeys: true, preferMap: true } as const

function addressMap(address: SshAddress): Map<number, unknown> {
  const fields: Array<[number, unknown]> = [
    [1, address.network],
    [2, address.host],
    [3, address.port],
  ]
  return new Map(fields)
}

function loginMap(login: SshLogin): Map<number, unknown> {
  const fields: Array<[number, unknown]> = [
    [1, login.kind],
    [2, login.user],
    [3, login.default],
    [4, login.allowedMachineIds],
    [5, login.approval],
  ]
  return new Map(fields)
}

/** Encode every security-relevant field under a host-specific domain and version. */
function encodeUnsignedSshHostEntry(entry: UnsignedSshHostEntry): Uint8Array {
  return encode(
    new Map<number, unknown>([
      [1, SSH_ENTRY_DOMAIN],
      [2, SSH_ENTRY_VERSION],
      [3, entry.spaceId],
      [4, entry.id],
      [5, entry.machineId],
      [6, entry.name],
      [7, entry.addresses.map(addressMap)],
      [8, entry.logins.map(loginMap)],
      [9, entry.sshPublicKey],
      [10, entry.hostKey],
      [11, entry.tunnelPublicKeys],
      [12, entry.wakeProvider],
      [13, entry.signer],
      [14, entry.signedAt],
    ]),
    dcbor,
  )
}

export function sshHostEntryContentHash(entry: UnsignedSshHostEntry): string {
  return Buffer.from(sha256(encodeUnsignedSshHostEntry(entry))).toString('base64url')
}

export function signSshHostEntry(
  entry: UnsignedSshHostEntry,
  signingPrivateKey: Uint8Array,
): SignedSshHostEntry {
  return {
    ...entry,
    signature: ed25519.sign(sha256(encodeUnsignedSshHostEntry(entry)), signingPrivateKey),
  }
}

function trustedSigningKey(state: TrustState, signer: string): Uint8Array | null {
  return state.keys.get(signer)?.signingPublicKey ?? null
}

/** Accept only a currently trusted signature which does not roll a host back or collide by name. */
export function decideSshHostEntry(input: {
  entry: SignedSshHostEntry
  trustState: TrustState | null
  remembered?: RememberedSshHost
  colliding: boolean
}): SshEntryDecision {
  if (!input.trustState) return { accepted: false, reason: 'no-verified-trust-log' }
  const signingKey = trustedSigningKey(input.trustState, input.entry.signer)
  if (!signingKey) return { accepted: false, reason: 'signer-not-trusted' }
  const { signature, ...unsigned } = input.entry
  if (
    signature.byteLength !== 64 ||
    !ed25519.verify(signature, sha256(encodeUnsignedSshHostEntry(unsigned)), signingKey)
  ) {
    return { accepted: false, reason: 'invalid-signature' }
  }
  if (input.colliding) return { accepted: false, reason: 'name-collision' }
  const remembered = {
    signedAt: input.entry.signedAt,
    contentHash: sshHostEntryContentHash(unsigned),
  }
  if (input.remembered && input.entry.signedAt < input.remembered.signedAt) {
    return { accepted: false, reason: 'older-entry' }
  }
  if (
    input.remembered &&
    input.entry.signedAt === input.remembered.signedAt &&
    remembered.contentHash !== input.remembered.contentHash
  ) {
    return { accepted: false, reason: 'same-time-different-content' }
  }
  return { accepted: true, remembered }
}

export function collidingSshHostIds(
  entries: readonly Pick<SignedSshHostEntry, 'id' | 'name' | 'machineId'>[],
): Set<string> {
  const ids = new Set<string>()
  const byName = new Map<string, string[]>()
  for (const entry of entries) {
    const named = byName.get(entry.name) ?? []
    named.push(entry.id)
    byName.set(entry.name, named)
  }
  for (const entryIds of byName.values()) {
    if (entryIds.length > 1) for (const id of entryIds) ids.add(id)
  }
  return ids
}
