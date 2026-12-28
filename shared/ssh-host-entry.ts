// concern: SSH host entry wire contract
/** Strict validation shared by signing clients and the hosted record edge. */

import { z } from 'zod'
import { PLATFORM_SLUG } from './brand.ts'

const safeToken = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/)
const safeHost = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9][A-Za-z0-9.:-]*$/)
const publicKey = z
  .string()
  .regex(/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: [A-Za-z0-9][A-Za-z0-9._@+-]*)?$/)

const sshAddressSchema = z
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

export const unsignedSshHostEntrySchema = z
  .object({
    id: z.string().uuid(),
    spaceId: z.string().uuid(),
    machineId: z.string().uuid().nullable(),
    name: safeToken,
    addresses: z.array(sshAddressSchema),
    logins: z.array(sshLoginSchema).min(1),
    sshPublicKey: publicKey,
    hostKey: publicKey,
    tunnelPublicKeys: z.array(publicKey),
    wakeProvider: safeToken.nullable(),
    signer: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
    signedAt: z.number().int().nonnegative(),
  })
  .strict()

export const serializedSshHostEntrySchema = unsignedSshHostEntrySchema.extend({
  signature: z
    .string()
    .base64url()
    .refine((value) => Buffer.from(value, 'base64url').byteLength === 64),
})

export type SshAddress = z.infer<typeof sshAddressSchema>
export type SshLogin = z.infer<typeof sshLoginSchema>
export type UnsignedSshHostEntry = z.infer<typeof unsignedSshHostEntrySchema>
