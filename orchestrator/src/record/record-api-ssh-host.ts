// concern: record API SSH host routes
/** Validates and presents signed SSH host entries; database work belongs to the service. */

import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { RecordIdentity } from './record-auth.ts'

const safeToken = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/)
const safeHost = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9][A-Za-z0-9.:-]*$/)
const address = z.object({
  network: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
  host: safeHost,
  port: z.number().int().min(1).max(65_535),
})
const login = z.object({
  kind: z.enum([PLATFORM_SLUG, 'external']),
  user: safeToken,
  default: z.boolean(),
  allowedMachineIds: z.union([z.literal('all'), z.array(z.string().uuid())]),
  approval: z.enum(['none', 'ask']),
})
const publicKey = z
  .string()
  .regex(/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: [A-Za-z0-9][A-Za-z0-9._@+-]*)?$/)
const recordSshHostSchema = z.object({
  id: z.string().uuid(),
  spaceId: z.string().uuid(),
  machineId: z.string().uuid().nullable(),
  name: safeToken,
  addresses: z.array(address),
  logins: z.array(login).min(1),
  sshPublicKey: publicKey,
  hostKey: publicKey,
  tunnelPublicKeys: z.array(publicKey),
  wakeProvider: safeToken.nullable(),
  signer: safeToken,
  signedAt: z.number().int().nonnegative(),
  signature: z
    .string()
    .base64url()
    .refine((value) => Buffer.from(value, 'base64url').byteLength === 64),
})

type Environment = { Variables: { identity: RecordIdentity; destinationSpaceId?: string } }
type StoredSshHost = z.infer<typeof recordSshHostSchema>
export const SSH_HOSTS_PAGE_SIZE = 100

export type RecordSshHostRouteDeps = {
  recordUrl: string
  listSshHosts?(input: {
    url: string
    identity: RecordIdentity
    cursor?: string
    limit: number
  }): Promise<{ hosts: StoredSshHost[]; nextCursor: string | null }>
  writeSshHost?(input: {
    url: string
    identity: RecordIdentity
    entry: StoredSshHost
  }): Promise<void>
  removeSshHost?(input: { url: string; identity: RecordIdentity; id: string }): Promise<void>
}

export function registerRecordSshHostRoutes(
  app: Hono<Environment>,
  deps: RecordSshHostRouteDeps,
  ports: {
    scope(context: Context<Environment>): unknown | null
    noSpace(context: Context<Environment>): Response
  },
): void {
  app.get('/v1/ssh/hosts', async (context) => {
    if (!ports.scope(context)) return ports.noSpace(context)
    if (!deps.listSshHosts) return context.json({ error: 'SSH host listing is not available' }, 501)
    const query = z.object({ cursor: z.string().uuid().optional() }).safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid SSH host cursor' }, 400)
    return context.json(
      await deps.listSshHosts({
        url: deps.recordUrl,
        identity: context.get('identity'),
        cursor: query.data.cursor,
        limit: SSH_HOSTS_PAGE_SIZE,
      }),
    )
  })
  app.put('/v1/ssh/hosts', async (context) => {
    if (!ports.scope(context)) return ports.noSpace(context)
    if (!deps.writeSshHost) return context.json({ error: 'SSH host writing is not available' }, 501)
    const entry = recordSshHostSchema.safeParse(await context.req.json().catch(() => null))
    if (!entry.success) return context.json({ error: 'invalid SSH host entry' }, 400)
    try {
      await deps.writeSshHost({
        url: deps.recordUrl,
        identity: context.get('identity'),
        entry: entry.data,
      })
      return context.json({ ok: true as const })
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : String(error) }, 409)
    }
  })
  app.delete('/v1/ssh/hosts', async (context) => {
    if (!ports.scope(context)) return ports.noSpace(context)
    if (!deps.removeSshHost)
      return context.json({ error: 'SSH host removal is not available' }, 501)
    const body = z
      .object({ id: z.string().uuid() })
      .safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid SSH host removal' }, 400)
    try {
      await deps.removeSshHost({
        url: deps.recordUrl,
        identity: context.get('identity'),
        id: body.data.id,
      })
      return context.json({ ok: true as const })
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : String(error) }, 409)
    }
  })
}
