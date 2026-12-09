// concern: record-api-board
/** Hosted board HTTP routes. Must not know SQL or local execution. */

import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { type ProseGateField, proseGate } from '../../../shared/prose/prose-gate.ts'
import type { WriteSpaceRefusal } from '../../../shared/record-remedies.ts'
import { recordRequestNature } from '../../../shared/record-space-request.ts'
import { parseReplyAudienceOption } from '../board/board-reply-audience.ts'
import { hostedProseOptions } from './record-api-prose.ts'
import {
  type RecordWriteTelemetryEnvironment,
  recordDestinationlessWrite,
} from './record-api-write-telemetry.ts'
import type { RecordIdentity } from './record-auth.ts'
import {
  BOARD_CHANGES_PAGE_LIMIT,
  BOARD_CLAIMS_PAGE_LIMIT,
  BOARD_PURPOSES,
  defaultBoardPurpose,
  type HostedBoardAcceptInput,
  type HostedBoardChanges,
  type HostedBoardClaim,
  type HostedBoardFilingCompleteInput,
  type HostedBoardFilingFailInput,
  type HostedBoardMessage,
  type HostedBoardOverview,
  type HostedBoardOverviewFilters,
  type HostedBoardPostInput,
  type HostedBoardReachPage,
  type HostedBoardReceipt,
  type HostedBoardReceiptInput,
  type HostedBoardReplyInput,
  type HostedBoardSessionInput,
  type HostedBoardStatus,
  type HostedBoardSuccessorInput,
  type HostedBoardSuccessorResult,
  type HostedBoardTakeClaimInput,
  type HostedBoardThread,
  type HostedBoardWriteServerResponse,
  RecordBoardError,
} from './record-board-contract.ts'
import {
  type BoardStreamClock,
  type BoardStreamRegistry,
  type BoardWakeSource,
  boardStreamResponse,
} from './record-board-stream.ts'
import { type BoardTenant, hostedBoardStoreRefusal } from './record-board-tx.ts'
import { decodeRecordCursor, type RecordCursor } from './record-cursor.ts'

type ApiEnvironment = RecordWriteTelemetryEnvironment
type BoardRouteContext = Context<ApiEnvironment>

const idSchema = z.string().uuid()
const isoSchema = z.string().datetime({ offset: true })
const sessionSchema = z.string().min(1).nullable().optional()
const headerValueSchema = z.string().refine((value) => !/[\r\n\u2028\u2029]/.test(value))
const replyAudienceSchema = z
  .string()
  .min(1)
  .transform((value, context) => {
    try {
      return parseReplyAudienceOption(value)
    } catch (error) {
      context.addIssue({
        code: 'custom',
        message: error instanceof Error ? error.message : String(error),
      })
      return z.NEVER
    }
  })
const postSchema = z
  .object({
    id: idSchema,
    kind: z.enum(['notice', 'question']),
    purpose: z.enum(BOARD_PURPOSES).optional(),
    audience: z.string().min(1),
    title: headerValueSchema,
    body: z.string(),
    ackRequired: z.boolean().optional(),
    ackDeadline: isoSchema.nullable().optional(),
    expiresAt: isoSchema,
    task: headerValueSchema.optional(),
    paths: z.array(headerValueSchema).optional(),
    topics: z.array(headerValueSchema).optional(),
    authorSession: sessionSchema,
    authorHarness: z.string().min(1).nullable().optional(),
    authorMachineId: idSchema.nullable().optional(),
    authorRunId: idSchema.nullable().optional(),
    project: z.string().min(1).optional(),
    projectId: idSchema.nullable().optional(),
    currentTaskKey: z.string().min(1).nullable().optional(),
  })
  .strict()
  .transform((input) => ({
    ...input,
    purpose: defaultBoardPurpose(input.purpose, Boolean(input.ackRequired)),
  }))
const replySchema = z
  .object({
    id: idSchema,
    body: z.string(),
    audience: replyAudienceSchema.optional(),
    authorSession: sessionSchema,
    authorHarness: z.string().min(1).nullable().optional(),
    authorMachineId: idSchema.nullable().optional(),
    authorRunId: idSchema.nullable().optional(),
    project: z.string().min(1).optional(),
    projectId: idSchema.nullable().optional(),
  })
  .strict()
const sessionBody = z.object({ authorSession: sessionSchema }).strict()
const acceptSchema = z.object({ replyId: idSchema, authorSession: sessionSchema }).strict()
const filingCompleteSchema = z.object({ noteId: idSchema, authorSession: sessionSchema }).strict()
const filingFailSchema = z
  .object({ error: z.string().min(1), authorSession: sessionSchema })
  .strict()
const receiptSchema = z
  .object({
    messageId: idSchema,
    readerSession: z.string().min(1),
    readerRunRecordId: idSchema.nullable().optional(),
    audienceAtPosting: z.boolean(),
    delivered: z.boolean().optional(),
    acknowledged: z.boolean().optional(),
  })
  .strict()
const overviewQuerySchema = z.object({
  kind: z.enum(['notice', 'question']).optional(),
  open: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
  includeEnded: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
  ownTitlePrefix: headerValueSchema.optional(),
})
const takeClaimSchema = z
  .object({
    id: idSchema,
    project: z.string().min(1),
    projectId: idSchema,
    subject: headerValueSchema.min(1),
    durationMs: z.number().int().positive().optional(),
    runId: idSchema.nullable().optional(),
    note: headerValueSchema.optional(),
    holderSession: sessionSchema,
  })
  .strict()
const holderBody = z.object({ holderSession: sessionSchema }).strict()
const releaseTaskSchema = z
  .object({
    project: z.string().min(1),
    projectId: idSchema,
    key: z.string().min(1),
  })
  .strict()
const releaseSessionSchema = z.object({ holderSession: z.string().min(1) }).strict()
const claimListSchema = z
  .object({
    project: z.string().min(1),
    projectId: idSchema,
    openOnly: z
      .literal('true')
      .optional()
      .transform((value) => value === 'true'),
    subjectKind: z.literal('task').optional(),
    subjectValue: z
      .array(z.string().min(1))
      .max(BOARD_CLAIMS_PAGE_LIMIT, {
        message: `subjectValue accepts at most ${BOARD_CLAIMS_PAGE_LIMIT} values; send fewer values`,
      })
      .optional(),
    holderSession: z.string().min(1).optional(),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(BOARD_CLAIMS_PAGE_LIMIT, {
        message: `limit must be between 1 and ${BOARD_CLAIMS_PAGE_LIMIT}`,
      })
      .default(BOARD_CLAIMS_PAGE_LIMIT),
    after: z
      .string()
      .optional()
      .transform((value, context): RecordCursor | undefined => {
        if (value === undefined) return undefined
        try {
          return decodeRecordCursor(value)
        } catch {
          context.addIssue({
            code: 'custom',
            message: 'after must be a valid board claim cursor; omit after and retry',
          })
          return z.NEVER
        }
      }),
  })
  .superRefine((query, context) => {
    if (query.subjectValue?.length && !query.subjectKind) {
      context.addIssue({
        code: 'custom',
        path: ['subjectValue'],
        message: 'subjectValue requires subjectKind=task',
      })
    }
    if (query.subjectKind && !query.subjectValue?.length) {
      context.addIssue({
        code: 'custom',
        path: ['subjectKind'],
        message:
          'subjectKind=task requires at least one subjectValue; add subjectValue or omit subjectKind',
      })
    }
  })
  .transform(({ subjectValue, ...query }) => ({ ...query, subjectValues: subjectValue }))
const successorSchema = z
  .object({ messageId: idSchema, candidateSession: z.string().min(1) })
  .strict()
const presenceSchema = z.array(
  z.object({
    session: z.string().min(1),
    projectId: idSchema,
    role: z.literal('architect'),
    firstSeen: isoSchema,
    lastSeen: isoSchema,
  }),
)

export type RecordBoardDeps = {
  boardWakeSource: BoardWakeSource
  boardStreamRegistry: BoardStreamRegistry
  boardStreamClock?: BoardStreamClock
  readBoardHead(input: BoardTenant): Promise<string>
  listBoardMessages(input: BoardTenant & HostedBoardOverviewFilters): Promise<HostedBoardOverview>
  postBoardMessage(
    input: BoardTenant & HostedBoardPostInput,
  ): Promise<HostedBoardWriteServerResponse>
  replyBoardMessage(
    input: BoardTenant & HostedBoardReplyInput & { rootId: string },
  ): Promise<HostedBoardWriteServerResponse>
  withdrawBoardMessage(
    input: BoardTenant & HostedBoardSessionInput & { id: string },
  ): Promise<HostedBoardMessage>
  acceptBoardAnswer(
    input: BoardTenant & HostedBoardAcceptInput & { id: string },
  ): Promise<HostedBoardThread>
  takeBoardFilingLease(
    input: BoardTenant & HostedBoardSessionInput & { id: string },
  ): Promise<HostedBoardMessage>
  completeBoardFilingLease(
    input: BoardTenant & HostedBoardFilingCompleteInput & { id: string },
  ): Promise<HostedBoardMessage>
  failBoardFilingLease(
    input: BoardTenant & HostedBoardFilingFailInput & { id: string },
  ): Promise<HostedBoardMessage>
  readBoardThread(input: BoardTenant & { id: string }): Promise<HostedBoardThread>
  boardStatus(input: BoardTenant & { id: string }): Promise<HostedBoardStatus>
  putBoardReceipt(input: BoardTenant & HostedBoardReceiptInput): Promise<HostedBoardReceipt>
  listBoardReach(
    input: BoardTenant & { since: string; after?: RecordCursor; limit?: number },
  ): Promise<HostedBoardReachPage>
  listBoardChanges(
    input: BoardTenant & {
      after: string
      limit?: number
      machineId?: string | null
      presence?: import('./record-board-contract.ts').HostedBoardPresenceInput[]
    },
  ): Promise<HostedBoardChanges>
  takeBoardSuccessor(
    input: BoardTenant & HostedBoardSuccessorInput,
  ): Promise<HostedBoardSuccessorResult>
  takeBoardClaim(
    input: BoardTenant & HostedBoardTakeClaimInput,
  ): Promise<HostedBoardClaim & { action: 'taken' | 'renewed' | 'taken-over' }>
  renewBoardClaim(
    input: BoardTenant & { id: string; holderSession?: string | null },
  ): Promise<HostedBoardClaim>
  releaseBoardClaim(
    input: BoardTenant & { id: string; holderSession?: string | null },
  ): Promise<HostedBoardClaim>
  listBoardClaims(
    input: BoardTenant & {
      project: string
      projectId?: string | null
      openOnly?: boolean
      subjectKind?: 'task'
      subjectValues?: string[]
      holderSession?: string
      limit?: number
      after?: RecordCursor
    },
  ): Promise<{ claims: HostedBoardClaim[]; nextCursor: string | null }>
  releaseBoardTaskClaims(
    input: BoardTenant & { project: string; projectId?: string | null; key: string },
  ): Promise<{ released: number }>
  releaseBoardSessionClaims(
    input: BoardTenant & { holderSession: string },
  ): Promise<{ released: number }>
}

function boardTenant(
  recordUrl: string,
  identity: RecordIdentity,
  destinationSpaceId?: string,
): BoardTenant | null {
  const spaceId = destinationSpaceId ?? identity.personalSpaceId
  if (!spaceId) return null
  return {
    url: recordUrl,
    userId: identity.user.id,
    spaceId: String(spaceId),
    spaceIds: identity.memberships.map((row) => String(row.space_id)),
  }
}

type BoardRequestTenant = BoardTenant | WriteSpaceRefusal | null

function boardRequestTenant(context: BoardRouteContext, recordUrl: string): BoardRequestTenant {
  recordDestinationlessWrite(context)
  const destination = context.get('destinationSpaceId')
  if (recordRequestNature(context.req.method) === 'write' && destination === undefined)
    return { refused: 'write-destination' }
  return boardTenant(recordUrl, context.get('identity'), destination)
}

function registerBoardStreamRoute(
  app: Hono<ApiEnvironment>,
  deps: {
    recordUrl: string
    readSession(headers: Headers): Promise<RecordIdentity | null>
  } & RecordBoardDeps,
): void {
  app.get('/v1/board/stream', (context) => {
    return boardStreamResponse({
      readTenant: async () => {
        const identity = await deps.readSession(context.req.raw.headers)
        return identity ? boardTenant(deps.recordUrl, identity) : null
      },
      wakeSource: deps.boardWakeSource,
      registry: deps.boardStreamRegistry,
      readHead: deps.readBoardHead,
      signal: context.req.raw.signal,
      clock: deps.boardStreamClock,
    })
  })
}

async function readJson(context: Context<ApiEnvironment>): Promise<unknown> {
  return context.req.json().catch(() => null)
}

async function assertHostedBoardProse(
  context: Context<ApiEnvironment>,
  fields: ProseGateField[],
): Promise<void> {
  const checked = await proseGate(fields, hostedProseOptions(context.get('identity')))
  // These routes have no warning channel; R8 notices are intentionally omitted from the response.
  if (checked.refusal) throw new RecordBoardError(checked.refusal, 400)
}

function registerBoardWriteRoutes(
  app: Hono<ApiEnvironment>,
  deps: RecordBoardDeps,
  helpers: {
    noSpace(context: Context<ApiEnvironment>, refusal?: WriteSpaceRefusal | null): Response
  },
  tenantOf: (context: Context<ApiEnvironment>) => BoardRequestTenant,
  writeError: (context: Context<ApiEnvironment>, error: unknown) => Response | Promise<Response>,
): void {
  app.put('/v1/board/messages', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const body = postSchema.safeParse(await readJson(context))
    if (!body.success) return context.json({ error: 'invalid board message' }, 400)
    try {
      await assertHostedBoardProse(context, [
        { field: 'title', text: body.data.title, prior: null },
        { field: 'body', text: body.data.body, prior: null },
      ])
      return context.json(await deps.postBoardMessage({ ...tenant, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/board/messages/:id/replies', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const id = idSchema.safeParse(context.req.param('id'))
    const body = replySchema.safeParse(await readJson(context))
    if (!id.success || !body.success) return context.json({ error: 'invalid board reply' }, 400)
    try {
      await assertHostedBoardProse(context, [{ field: 'body', text: body.data.body, prior: null }])
      return context.json(
        await deps.replyBoardMessage({ ...tenant, ...body.data, rootId: id.data }),
      )
    } catch (error) {
      return writeError(context, error)
    }
  })
}

function registerBoardCoordinationRoutes(
  app: Hono<ApiEnvironment>,
  deps: RecordBoardDeps,
  helpers: { noSpace(context: BoardRouteContext, refusal?: WriteSpaceRefusal | null): Response },
  tenantOf: (context: BoardRouteContext) => BoardRequestTenant,
  writeError: (context: BoardRouteContext, error: unknown) => Response | Promise<Response>,
): void {
  app.get('/v1/board/changes', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const query = z
      .object({
        after: z.string().regex(/^\d+$/).default('0'),
        limit: z.coerce.number().int().min(1).max(BOARD_CHANGES_PAGE_LIMIT).optional(),
        machineId: idSchema.nullable().optional(),
        presence: z
          .string()
          .optional()
          .transform((value, context) => {
            if (!value) return undefined
            try {
              const parsed = presenceSchema.safeParse(JSON.parse(value))
              if (parsed.success) return parsed.data
            } catch {}
            context.addIssue({ code: 'custom', message: 'invalid board presence' })
            return z.NEVER
          }),
      })
      .safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid board changes query' }, 400)
    try {
      return context.json(await deps.listBoardChanges({ ...tenant, ...query.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.put('/v1/board/successor', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const body = successorSchema.safeParse(await readJson(context))
    if (!body.success) return context.json({ error: 'invalid board successor take' }, 400)
    try {
      return context.json(await deps.takeBoardSuccessor({ ...tenant, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
}

function registerBoardClaimRoutes(
  app: Hono<ApiEnvironment>,
  deps: RecordBoardDeps,
  helpers: { noSpace(context: BoardRouteContext, refusal?: WriteSpaceRefusal | null): Response },
  tenantOf: (context: BoardRouteContext) => BoardRequestTenant,
  writeError: (context: BoardRouteContext, error: unknown) => Response | Promise<Response>,
): void {
  app.put('/v1/board/claims', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const body = takeClaimSchema.safeParse(await readJson(context))
    if (!body.success) return context.json({ error: 'invalid board claim take' }, 400)
    try {
      return context.json(await deps.takeBoardClaim({ ...tenant, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/board/claims/release-task', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const body = releaseTaskSchema.safeParse(await readJson(context))
    if (!body.success) return context.json({ error: 'invalid board claim release-task' }, 400)
    try {
      return context.json(await deps.releaseBoardTaskClaims({ ...tenant, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/board/claims/release-session', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const body = releaseSessionSchema.safeParse(await readJson(context))
    if (!body.success) return context.json({ error: 'invalid board claim release-session' }, 400)
    if (body.data.holderSession.startsWith('operator:')) {
      return context.json(
        {
          error:
            'a machine-derived operator session is shared by every terminal session on the machine and cannot be released',
          remedy:
            'pass the harness session id that took the claims, or release each claim by its id',
        },
        400,
      )
    }
    try {
      return context.json(await deps.releaseBoardSessionClaims({ ...tenant, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/board/claims/:id/renew', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const id = idSchema.safeParse(context.req.param('id'))
    const body = holderBody.safeParse((await readJson(context)) ?? {})
    if (!id.success || !body.success)
      return context.json({ error: 'invalid board claim renew' }, 400)
    try {
      return context.json(await deps.renewBoardClaim({ ...tenant, id: id.data, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/board/claims/:id/release', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const id = idSchema.safeParse(context.req.param('id'))
    const body = holderBody.safeParse((await readJson(context)) ?? {})
    if (!id.success || !body.success)
      return context.json({ error: 'invalid board claim release' }, 400)
    try {
      return context.json(await deps.releaseBoardClaim({ ...tenant, id: id.data, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.get('/v1/board/claims', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const query = claimListSchema.safeParse({
      ...context.req.query(),
      subjectValue: context.req.queries('subjectValue'),
    })
    if (!query.success)
      return context.json(
        { error: query.error.issues[0]?.message ?? 'invalid board claim list query' },
        400,
      )
    try {
      return context.json(await deps.listBoardClaims({ ...tenant, ...query.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
}

export function registerRecordBoardRoutes(
  app: Hono<ApiEnvironment>,
  deps: {
    recordUrl: string
    readSession(headers: Headers): Promise<RecordIdentity | null>
  } & RecordBoardDeps,
  helpers: {
    noSpace(context: Context<ApiEnvironment>, refusal?: WriteSpaceRefusal | null): Response
    writeError(context: Context<ApiEnvironment>, error: unknown): Response | Promise<Response>
  },
): void {
  const tenantOf = (context: Context<ApiEnvironment>) => boardRequestTenant(context, deps.recordUrl)
  const writeError = (context: Context<ApiEnvironment>, error: unknown) =>
    helpers.writeError(context, hostedBoardStoreRefusal(error) ?? error)

  registerBoardStreamRoute(app, deps)
  registerBoardCoordinationRoutes(app, deps, helpers, tenantOf, writeError)
  registerBoardClaimRoutes(app, deps, helpers, tenantOf, writeError)

  app.get('/v1/board/messages', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const query = overviewQuerySchema.safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid board messages query' }, 400)
    try {
      return context.json(await deps.listBoardMessages({ ...tenant, ...query.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  registerBoardWriteRoutes(app, deps, helpers, tenantOf, writeError)
  app.post('/v1/board/messages/:id/withdraw', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const id = idSchema.safeParse(context.req.param('id'))
    const body = sessionBody.safeParse((await readJson(context)) ?? {})
    if (!id.success || !body.success) return context.json({ error: 'invalid board withdraw' }, 400)
    try {
      return context.json(await deps.withdrawBoardMessage({ ...tenant, id: id.data, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/board/messages/:id/accept', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const id = idSchema.safeParse(context.req.param('id'))
    const body = acceptSchema.safeParse(await readJson(context))
    if (!id.success || !body.success) return context.json({ error: 'invalid board accept' }, 400)
    try {
      return context.json(await deps.acceptBoardAnswer({ ...tenant, id: id.data, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/board/messages/:id/filing-lease/complete', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const id = idSchema.safeParse(context.req.param('id'))
    const body = filingCompleteSchema.safeParse(await readJson(context))
    if (!id.success || !body.success)
      return context.json({ error: 'invalid board filing lease complete' }, 400)
    try {
      return context.json(
        await deps.completeBoardFilingLease({ ...tenant, id: id.data, ...body.data }),
      )
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/board/messages/:id/filing-lease/fail', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const id = idSchema.safeParse(context.req.param('id'))
    const body = filingFailSchema.safeParse(await readJson(context))
    if (!id.success || !body.success)
      return context.json({ error: 'invalid board filing lease fail' }, 400)
    try {
      return context.json(await deps.failBoardFilingLease({ ...tenant, id: id.data, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/board/messages/:id/filing-lease', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const id = idSchema.safeParse(context.req.param('id'))
    const body = sessionBody.safeParse((await readJson(context)) ?? {})
    if (!id.success || !body.success)
      return context.json({ error: 'invalid board filing lease' }, 400)
    try {
      return context.json(await deps.takeBoardFilingLease({ ...tenant, id: id.data, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.get('/v1/board/threads/:id', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const id = idSchema.safeParse(context.req.param('id'))
    if (!id.success) return context.json({ error: 'board thread id must be a uuid' }, 400)
    try {
      return context.json(await deps.readBoardThread({ ...tenant, id: id.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.get('/v1/board/messages/:id/status', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const id = idSchema.safeParse(context.req.param('id'))
    if (!id.success) return context.json({ error: 'board message id must be a uuid' }, 400)
    try {
      return context.json(await deps.boardStatus({ ...tenant, id: id.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.put('/v1/board/receipts', async (context) => {
    const tenant = tenantOf(context)
    if (!tenant || 'refused' in tenant) return helpers.noSpace(context, tenant)
    const body = receiptSchema.safeParse(await readJson(context))
    if (!body.success) return context.json({ error: 'invalid board receipt' }, 400)
    try {
      return context.json(await deps.putBoardReceipt({ ...tenant, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
}
