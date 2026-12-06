// concern: record API machine trust log routes
/** Validates and renders tenant-bound trust-log reads and appends. */

import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { MACHINE_TRUST_LOG_PAGE_LIMIT } from '../../../shared/record-paging-contract.ts'
import type { RecordConfigRouteDeps } from './record-api-config-contract.ts'
import { base64urlSchema, decoded, encoded } from './record-api-wire.ts'
import type { RecordIdentity } from './record-auth.ts'

type ApiEnvironment = { Variables: { identity: RecordIdentity; destinationSpaceId?: string } }
type Tenant = { url: string; userId: string; spaceId: string; spaceIds: string[] }
type Routes = Pick<RecordConfigRouteDeps, 'readMachineTrustLog' | 'appendMachineTrustLogEntry'>
type RouteContext = {
  scope(context: Context<ApiEnvironment>): Tenant | null
  noSpace(context: Context<ApiEnvironment>): Response
  writeError(context: Context<ApiEnvironment>, error: unknown): Response
}

export function registerRecordMachineTrustLogRoutes(
  app: Hono<ApiEnvironment>,
  deps: Routes,
  route: RouteContext,
): void {
  app.get('/v1/config/trust-log', async (context) => {
    const active = route.scope(context)
    if (!active) return route.noSpace(context)
    const query = z
      .object({
        limit: z.coerce.number().int().min(1).max(MACHINE_TRUST_LOG_PAGE_LIMIT).optional(),
        after: z.coerce.number().int().min(0).optional(),
      })
      .safeParse(context.req.query())
    if (!query.success) {
      const field = String(query.error.issues[0]?.path[0] ?? 'query')
      return context.json(
        {
          error:
            field === 'limit'
              ? `trust log limit must be between 1 and ${MACHINE_TRUST_LOG_PAGE_LIMIT}; send a smaller limit`
              : `trust log ${field} is invalid; correct ${field} and retry`,
        },
        400,
      )
    }
    const page = await deps.readMachineTrustLog({
      ...active,
      limit: query.data.limit ?? MACHINE_TRUST_LOG_PAGE_LIMIT,
      after: query.data.after ?? null,
    })
    if (
      query.data.limit === undefined &&
      query.data.after === undefined &&
      page.nextCursor !== null
    )
      return context.json(
        { error: 'trust log exceeds the legacy response; upgrade the client to use paging' },
        409,
      )
    return context.json({ entries: page.entries.map(encoded), nextCursor: page.nextCursor })
  })
  app.post('/v1/config/trust-log', async (context) => {
    const active = route.scope(context)
    if (!active) return route.noSpace(context)
    const body = z
      .object({ expectedHead: base64urlSchema.nullable(), entry: base64urlSchema })
      .strict()
      .safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid machine trust log append body' }, 400)
    const expectedHead = body.data.expectedHead === null ? null : decoded(body.data.expectedHead)
    if (expectedHead !== null && expectedHead.byteLength !== 32)
      return context.json({ error: 'machine trust log expectedHead must be 32 bytes' }, 400)
    try {
      const hash = await deps.appendMachineTrustLogEntry({
        ...active,
        expectedHead,
        entry: decoded(body.data.entry),
      })
      return context.json({ hash: encoded(hash) })
    } catch (error) {
      return route.writeError(context, error)
    }
  })
}
