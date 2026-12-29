// concern: record-api-machine
/** Owns hosted machine name and retirement routes. */
import type { Hono } from 'hono'
import { timeout } from 'hono/timeout'
import { z } from 'zod'
import {
  type MachineNameResolution,
  type MachineRetirementMatch,
  machineRetirementTargetSchema,
  machineShortNameSchema,
} from './machine-name-resolution.ts'
import type { RecordIdentity } from './record-auth.ts'

type Environment = { Variables: { identity: RecordIdentity; destinationSpaceId?: string } }
export const MACHINE_NAMES_PAGE_SIZE = 100
export type RecordMachineRouteDeps = {
  recordUrl: string
  resolveMachineName?(input: {
    url: string
    identity: RecordIdentity
    shortName: string
  }): Promise<MachineNameResolution>
  listMachineNames?(input: {
    url: string
    identity: RecordIdentity
    cursor?: string
    limit: number
  }): Promise<{ names: string[]; nextCursor: string | null }>
  renameMachine?(input: {
    url: string
    identity: RecordIdentity
    machineId: string
    shortName?: string
    displayName?: string
  }): Promise<void>
  lookupMachineRetirement?(input: {
    url: string
    identity: RecordIdentity
    target: string
  }): Promise<MachineRetirementMatch[]>
  retireMachine?(
    input: {
      url: string
      identity: RecordIdentity
    } & ({ shortName: string } | { machineId: string }),
  ): Promise<string>
}

export function registerRecordMachineRoutes(
  app: Hono<Environment>,
  deps: RecordMachineRouteDeps,
): void {
  app.get('/v1/machine/names', async (context) => {
    if (!deps.listMachineNames)
      return context.json({ error: 'machine name listing is not available' }, 501)
    const query = z.object({ cursor: z.string().min(1).optional() }).safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid machine name cursor' }, 400)
    return context.json(
      await deps.listMachineNames({
        url: deps.recordUrl,
        identity: context.get('identity'),
        cursor: query.data.cursor,
        limit: MACHINE_NAMES_PAGE_SIZE,
      }),
    )
  })
  app.get('/v1/machine/name/resolve', timeout(5_000), async (context) => {
    if (!deps.resolveMachineName)
      return context.json({ error: 'machine name resolution is not available' }, 501)
    const name = machineShortNameSchema.safeParse(context.req.query('shortName'))
    if (!name.success) return context.json({ error: 'invalid machine short name' }, 400)
    return context.json(
      await deps.resolveMachineName({
        url: deps.recordUrl,
        identity: context.get('identity'),
        shortName: name.data,
      }),
    )
  })
  app.put('/v1/machine/name', async (context) => {
    if (!deps.renameMachine) return context.json({ error: 'machine rename is not available' }, 501)
    const body = z
      .object({
        machineId: z.string().uuid(),
        shortName: z.string().optional(),
        displayName: z.string().optional(),
      })
      .safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid machine rename' }, 400)
    try {
      await deps.renameMachine({
        url: deps.recordUrl,
        identity: context.get('identity'),
        ...body.data,
      })
      return context.json({ ok: true as const })
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : String(error) }, 409)
    }
  })
  app.get('/v1/machine/retire/lookup', timeout(5_000), async (context) => {
    if (!deps.lookupMachineRetirement)
      return context.json({ error: 'machine retirement lookup is not available' }, 501)
    const target = machineRetirementTargetSchema.safeParse(context.req.query('target'))
    if (!target.success) return context.json({ error: 'invalid machine retirement target' }, 400)
    try {
      return context.json(
        await deps.lookupMachineRetirement({
          url: deps.recordUrl,
          identity: context.get('identity'),
          target: target.data,
        }),
      )
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : String(error) }, 409)
    }
  })
  app.post('/v1/machine/retire', async (context) => {
    if (!deps.retireMachine) return context.json({ error: 'machine retire is not available' }, 501)
    const body = z
      .union([
        z.object({ machineId: z.string().uuid() }),
        z.object({ shortName: z.string().min(1) }),
      ])
      .safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid machine retirement' }, 400)
    try {
      const machineId = await deps.retireMachine({
        url: deps.recordUrl,
        identity: context.get('identity'),
        ...body.data,
      })
      return context.json({ machineId })
    } catch (error) {
      return context.json({ error: error instanceof Error ? error.message : String(error) }, 409)
    }
  })
}
