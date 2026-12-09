// concern: record-api-board-reach
/** Validates the hosted board reach list edge and delegates to its service. */

import type { Context, Hono } from 'hono'
import { z } from 'zod'
import type { RecordIdentity } from './record-auth.ts'
import {
  BOARD_REACH_PAGE_LIMIT,
  type HostedBoardReachPage,
} from './record-board-contract.ts'
import type { BoardTenant } from './record-board-tx.ts'
import { decodeRecordCursor, type RecordCursor } from './record-cursor.ts'

type ApiEnvironment = { Variables: { identity: RecordIdentity } }

const querySchema = z.object({
  since: z.string().datetime({ offset: true }),
  limit: z.coerce.number().int().min(1).max(BOARD_REACH_PAGE_LIMIT).default(BOARD_REACH_PAGE_LIMIT),
  after: z
    .string()
    .optional()
    .transform((value, context): RecordCursor | undefined => {
      if (value === undefined) return undefined
      try {
        return decodeRecordCursor(value)
      } catch {
        context.addIssue({ code: 'custom', message: 'after must be a valid board reach cursor' })
        return z.NEVER
      }
    }),
})

export function registerRecordBoardReachRoute(
  app: Hono<ApiEnvironment>,
  deps: {
    recordUrl: string
    listBoardReach(input: BoardTenant & z.infer<typeof querySchema>): Promise<HostedBoardReachPage>
  },
  ports: {
    noSpace(context: Context<ApiEnvironment>): Response
    writeError(context: Context<ApiEnvironment>, error: unknown): Response | Promise<Response>
  },
): void {
  app.get('/v1/board/reach', async (context) => {
    const identity = context.get('identity')
    if (!identity.personalSpaceId) return ports.noSpace(context)
    const query = querySchema.safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid board reach query' }, 400)
    try {
      return context.json(
        await deps.listBoardReach({
          ...query.data,
          url: deps.recordUrl,
          userId: identity.user.id,
          spaceId: String(identity.personalSpaceId),
          spaceIds: identity.memberships.map((row) => String(row.space_id)),
        }),
      )
    } catch (error) {
      return ports.writeError(context, error)
    }
  })
}
