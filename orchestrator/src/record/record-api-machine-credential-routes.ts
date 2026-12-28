// concern: record-api-machine-credential-routes
/** Owns minting, listing, and deleting user-owned machine credentials. */

import type { Hono } from 'hono'
import { z } from 'zod'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { MachineCredentialWire } from '../../../shared/record-machine-credential.ts'
import { recordSpaceMembershipRefusal } from '../../../shared/record-remedies.ts'
import { parseRecordSpaceMemberships } from '../../../shared/record-space-membership.ts'
import { recordSpaceAccessDecision } from '../../../shared/record-space-request.ts'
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
    spaceId: string | null,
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
    spaceId: string | null,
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
    const memberships = parseRecordSpaceMemberships(identity.memberships)
    if (!memberships.some((membership) => membership.spaceId === input.data.spaceId))
      return context.json(
        {
          error: `signed-in user is not a member of record space ${input.data.spaceId}`,
          remedy: recordSpaceMembershipRefusal(input.data.spaceId),
        },
        403,
      )
    const access = recordSpaceAccessDecision('write', input.data.spaceId, memberships)
    if (!access.allowed) return context.json({ error: access.error, remedy: access.remedy }, 403)
    return context.json(
      await deps.mintMachineCredential(context.req.raw.headers, identity, input.data),
      201,
    )
  })
  app.get('/v1/config/machine-credentials', async (context) => {
    const identity = context.get('identity')
    const spaceId = context.get('destinationSpaceId') ?? identity.activeSpaceId
    return context.json({
      credentials: await deps.listMachineCredentials(context.req.raw.headers, spaceId),
    })
  })
  app.delete('/v1/config/machine-credentials/:machineId', async (context) => {
    const machineId = keyIdSchema.safeParse(context.req.param('machineId'))
    if (!machineId.success) return context.json({ error: 'invalid machine key id' }, 400)
    const identity = context.get('identity')
    const spaceId = context.get('destinationSpaceId') ?? identity.activeSpaceId
    return context.json({
      deleted: await deps.deleteMachineCredential(context.req.raw.headers, spaceId, machineId.data),
    })
  })
}
