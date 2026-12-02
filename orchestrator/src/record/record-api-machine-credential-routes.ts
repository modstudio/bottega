// concern: record-api-machine-credential-routes
/** Owns minting, listing, and deleting user-owned machine credentials. */

import type { Hono } from 'hono'
import { z } from 'zod'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { MachineCredentialWire } from '../../../shared/record-machine-credential.ts'
import { idSchema, keyIdSchema } from './record-api-wire.ts'
import type { RecordIdentity } from './record-auth.ts'

type ApiEnvironment = { Variables: { identity: RecordIdentity; destinationSpaceId?: string } }

export type RecordMachineCredentialRouteDeps = {
  mintMachineCredential(
    headers: Headers,
    identity: RecordIdentity,
    input: { machineId: string; spaceId: string },
  ): Promise<{ id: string; name: string | null; start: string | null; key: string }>
  listMachineCredentials(
    headers: Headers,
    identity: RecordIdentity,
  ): Promise<
    Array<
      Omit<MachineCredentialWire, 'createdAt' | 'lastRequest'> & {
        createdAt: Date | string
        lastRequest: Date | string | null
      }
    >
  >
  deleteMachineCredential(
    headers: Headers,
    identity: RecordIdentity,
    machineId: string,
  ): Promise<boolean>
}

const machineCredentialBody = z.object({ machineId: keyIdSchema, spaceId: idSchema })

export function registerRecordMachineCredentialRoutes(
  app: Hono<ApiEnvironment>,
  deps: RecordMachineCredentialRouteDeps,
): void {
  app.post('/v1/config/machine-credentials', async (context) => {
    const identity = context.get('identity')
    if (identity.machine)
      return context.json(
        {
          error: 'minting a machine credential requires a record session',
          remedy: `run \`${PLATFORM_SLUG} record sign-in --email <email>\`, then approve the machine again`,
        },
        403,
      )
    const input = machineCredentialBody.safeParse(await context.req.json().catch(() => null))
    if (!input.success) return context.json({ error: 'invalid machine key body' }, 400)
    if (identity.activeSpaceId !== input.data.spaceId)
      return context.json(
        {
          error: 'machine credential space is not the active record space',
          remedy: `run \`${PLATFORM_SLUG} record space switch <slug>\` to select the credential space, then approve the machine again`,
        },
        403,
      )
    return context.json(
      await deps.mintMachineCredential(context.req.raw.headers, identity, input.data),
      201,
    )
  })
  app.get('/v1/config/machine-credentials', async (context) =>
    context.json({
      credentials: await deps.listMachineCredentials(
        context.req.raw.headers,
        context.get('identity'),
      ),
    }),
  )
  app.delete('/v1/config/machine-credentials/:machineId', async (context) => {
    const machineId = keyIdSchema.safeParse(context.req.param('machineId'))
    if (!machineId.success) return context.json({ error: 'invalid machine key id' }, 400)
    return context.json({
      deleted: await deps.deleteMachineCredential(
        context.req.raw.headers,
        context.get('identity'),
        machineId.data,
      ),
    })
  })
}
