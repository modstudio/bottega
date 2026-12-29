// concern: SSH host entry wire contract
/** Strict validation shared by signing clients and the hosted record edge. */

import { z } from 'zod'
import { PLATFORM_SLUG } from './brand.ts'

export const SSH_HOST_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/

export function parseSshDestination(value: string, { requireUser }: { requireUser: boolean }) {
  const parts = value.split('@')
  if (parts.length > 2 || (requireUser && parts.length !== 2)) return undefined
  if (parts.some((part) => !SSH_HOST_TOKEN_PATTERN.test(part))) return undefined
  return { name: parts.at(-1)!, user: parts.length === 2 ? parts[0] : undefined }
}

const safeToken = z.string().min(1).regex(SSH_HOST_TOKEN_PATTERN)
const safeHost = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9][A-Za-z0-9.:-]*$/)
/** An entry may carry a label because released clients can send one; `sshPublicKeyWithoutLabel` is what we publish. */
const SSH_ED25519_PUBLIC_KEY_PATTERN =
  /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: [A-Za-z0-9][A-Za-z0-9._@+-]*)?$/

/** The type and key of one public key line, whatever its label: the label is free text no reader needs. */
export function sshPublicKeyWithoutLabel(line: string): string | null {
  const trimmed = line.trim()
  if (/[\r\n]/.test(trimmed)) return null
  const key = trimmed.split(' ', 2).join(' ')
  return SSH_ED25519_PUBLIC_KEY_PATTERN.test(key) ? key : null
}
const publicKey = z.string().regex(SSH_ED25519_PUBLIC_KEY_PATTERN)

export const sshAddressSchema = z
  .object({
    network: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
    host: safeHost,
    port: z.number().int().min(1).max(65_535),
  })
  .strict()
const sshLoginSchema = z
  .object({
    kind: z.enum([PLATFORM_SLUG, 'external']),
    user: safeToken,
    default: z.boolean(),
    allowedMachineIds: z.union([z.literal('all'), z.array(z.string().uuid())]),
    approval: z.enum(['none', 'ask']),
  })
  .strict()

const hostEntry = z
  .object({
    id: z.string().uuid(),
    spaceId: z.string().uuid(),
    machineId: z.string().uuid().nullable(),
    name: safeToken,
    addresses: z.array(sshAddressSchema),
    logins: z.array(sshLoginSchema).min(1),
    sshPublicKey: publicKey.nullable(),
    hostKey: publicKey,
    tunnelPublicKeys: z.array(publicKey),
    wakeProvider: safeToken.nullable(),
    signer: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
    signedAt: z.number().int().nonnegative(),
  })
  .strict()

const machineKeyMatchesIdentity = (entry: {
  machineId: string | null
  sshPublicKey: string | null
}) => (entry.machineId === null) === (entry.sshPublicKey === null)
const keyInvariant = { path: ['sshPublicKey'], message: 'only machines have an SSH public key' }

export const unsignedSshHostEntrySchema = hostEntry.refine(machineKeyMatchesIdentity, keyInvariant)

export const serializedSshHostEntrySchema = hostEntry
  .extend({
    signature: z
      .string()
      .base64url()
      .refine((value) => Buffer.from(value, 'base64url').byteLength === 64),
  })
  .refine(machineKeyMatchesIdentity, keyInvariant)

export type SshAddress = z.infer<typeof sshAddressSchema>
export type SshLogin = z.infer<typeof sshLoginSchema>
export type UnsignedSshHostEntry = z.infer<typeof unsignedSshHostEntrySchema>
export type SerializedSshHostEntry = z.infer<typeof serializedSshHostEntrySchema>
export type SignedSshHostEntryData = UnsignedSshHostEntry & { signature: Uint8Array }

export function serializeSshHostEntry(entry: SignedSshHostEntryData): SerializedSshHostEntry {
  return {
    ...entry,
    signature: Buffer.from(entry.signature).toString('base64url'),
  }
}

export function deserializeSshHostEntry(entry: SerializedSshHostEntry): SignedSshHostEntryData {
  return {
    ...entry,
    signature: new Uint8Array(Buffer.from(entry.signature, 'base64url')),
  }
}
