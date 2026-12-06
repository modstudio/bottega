// concern: record-api
/** Owns the hosted JSON surface. Must not know SQL, local execution, or deployment. */

import { type Context, Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { builtCommitResponse } from '../../../shared/built-commit.ts'
import { DOC_AUDIENCES, DOC_KINDS, DOC_STATUSES, type DocAudience } from '../../../shared/docs.ts'
import { isPersonalItem } from '../../../shared/personal-item-space.ts'
import type { RecordClientAddresses } from '../../../shared/record-client-addresses.ts'
import type { RecordProject } from '../../../shared/record-project-contract.ts'
import {
  RECORD_SIGN_IN_REMEDY,
  recordCrossSpaceDestinationRefusal,
  recordWriteSpaceRefusal,
} from '../../../shared/record-remedies.ts'
import { recordRequestNature } from '../../../shared/record-space-request.ts'
import type { DocGenerator } from '../doc/doc-generator.ts'
import { VERDICT_INPUT_SCHEMA, type VerdictInput } from '../verdict/verdict-payload.ts'
import { VOID_EXCLUSION_REASON } from '../verdict/verdict-rules.ts'
import { registerRecordAccessRoutes, registerRecordCors } from './record-api-access.ts'
import type { RecordBoardDeps } from './record-api-board.ts'
import { type RecordChangeRouteDeps, registerRecordChangeRoute } from './record-api-changes.ts'
import type { RecordConfigRouteDeps } from './record-api-config-contract.ts'
import { configSecretPutBody } from './record-api-config-schema.ts'
import { registerRecordContextItemRoutes } from './record-api-context-items.ts'
import {
  type RecordCredentialRouteDeps,
  registerRecordCredentialRoutes,
} from './record-api-credential-routes.ts'
import { frontmatterOnlyRefusal, recordDocListPage } from './record-api-doc-list.ts'
import { hostedDocUpsert } from './record-api-doc-prose.ts'
import { registerRecordDocReadRoutes } from './record-api-doc-read-routes.ts'
import {
  docWriteContextSchema,
  recordCanonImportSchema,
  recordDocImportSchema,
  recordDocUpsertSchema,
} from './record-api-doc-schemas.ts'
import { recordDocumentScopes } from './record-api-doc-tenant.ts'
import { renderRecordApiRefusal } from './record-api-errors.ts'
import { type RecordLensRouteDeps, registerRecordLensRoutes } from './record-api-lens.ts'
import { registerRecordMaskWarnings } from './record-api-mask-warnings.ts'
import { type RecordPortRouteDeps, registerRecordPortRoutes } from './record-api-port.ts'
import { registerPublicDocRoutes, registerSignedDocSearchRoute } from './record-api-public-docs.ts'
import {
  type RecordQuestionRouteDeps,
  registerRecordQuestionRoutes,
} from './record-api-question.ts'
import { registerRecordReadRoutes } from './record-api-read-routes.ts'
import type { RecordReleaseRouteDeps } from './record-api-releases.ts'
import { registerRecordRequestSpace } from './record-api-request-space.ts'
import {
  type RecordSessionRouteDeps,
  registerRecordSessionRoutes,
} from './record-api-session-routes.ts'
import type { RecordSettingsRouteDeps } from './record-api-settings.ts'
import { registerRecordSpaceAgentRoutes } from './record-api-space-agents.ts'
import type { RecordSubjectRouteDeps } from './record-api-subjects.ts'
import { requestTenant } from './record-api-tenant.ts'
import {
  base64urlSchema,
  decoded,
  encoded,
  idSchema,
  inputConfigWrap,
  jsonConfigWrap,
  keyIdSchema,
} from './record-api-wire.ts'
import {
  type RecordWorkflowRouteDeps,
  registerRecordWorkflowRoutes,
} from './record-api-workflow.ts'
import { registerRecordWriteRoutes } from './record-api-write-routes.ts'
import {
  type RecordWriteTelemetryEnvironment,
  recordDestinationlessWrite,
  registerRecordWriteTelemetry,
} from './record-api-write-telemetry.ts'
import type { RecordIdentity } from './record-auth.ts'
import type { RecordCacheCounts } from './record-cache-counts-contract.ts'
import type { RecordCanonImportInput, RecordCanonImportResult } from './record-canon-import.ts'
import type { ConfigTenant } from './record-config.ts'
import { CONFIG_SCOPES, CONFIG_SECRETS_PAGE_LIMIT } from './record-config.ts'
import type {
  RecordContextHolderKind,
  RecordContextItem,
  RecordContextItemHolderGroup,
  RecordContextItemInput,
} from './record-context-items.ts'
import {
  decodeRecordCursor,
  decodeSnapshotListCursor,
  encodeRecordCursor,
  encodeSnapshotListCursor,
  pageRecordItems,
  type RecordCursor,
  type SnapshotListCursor,
} from './record-cursor.ts'
import type {
  RecordDoc,
  RecordDocImportInput,
  RecordDocListEntry,
  RecordDocListInput,
  RecordDocOrderInput,
  RecordDocRevision,
} from './record-docs.ts'
import { recordRequestReadKind } from './record-keyed-read.ts'
import type { RecordProjectPurgeResult } from './record-project-purge-contract.ts'
import type { RecordProjectUpsertInput } from './record-projects.ts'
import type {
  PublicRecordDoc,
  PublicRecordDocTreeItem,
  RecordDocSearchInput,
  RecordDocSearchMatch,
} from './record-public-docs.ts'
import type {
  RecordRun,
  RecordRunDetail,
  RecordRunsWindow,
  RecordRunsWindowInput,
} from './record-runs.ts'
import { runsWindowQuery } from './record-runs-window-query.ts'
import {
  RECORD_SNAPSHOTS_PAGE_LIMIT,
  type RecordSnapshot,
  SNAPSHOT_KINDS,
  type SnapshotKind,
} from './record-snapshots.ts'
import type { RecordSpaceAgent } from './record-space-agents.ts'
import type { RecordScore } from './record-verdicts.ts'

export const SNAPSHOT_MAX_BYTES = 1024 * 1024
const RECORD_API_POST_READ_ROUTES = new Set([
  '/v1/task-flow/presence',
  '/v1/task-flow/stage-summaries',
])

type ApiEnvironment = RecordWriteTelemetryEnvironment
type Tenant = Omit<ConfigTenant, 'spaceIds'> & { spaceIds: string[]; uuidKeyedRead?: true }
type Deps = RecordSubjectRouteDeps &
  RecordReleaseRouteDeps &
  RecordLensRouteDeps &
  RecordPortRouteDeps &
  RecordQuestionRouteDeps &
  RecordWorkflowRouteDeps &
  RecordChangeRouteDeps &
  RecordCredentialRouteDeps &
  RecordConfigRouteDeps &
  Parameters<typeof registerRecordWriteRoutes>[1] &
  RecordApiDeps
type RecordApiDeps = RecordSessionRouteDeps &
  RecordSettingsRouteDeps & {
    readContextItems(
      input: Tenant & {
        holders: Array<{ holderKind: RecordContextHolderKind; holderId: string }>
        slug?: string
      },
    ): Promise<RecordContextItem[]>
    readContextHolders(
      input: Tenant & { holderKind: RecordContextHolderKind },
    ): Promise<RecordContextItemHolderGroup[]>
    upsertContextItem(input: Tenant & RecordContextItemInput): Promise<unknown>
    deleteContextItem(
      input: Tenant & { id: string; expectedRevision?: string },
    ): Promise<{ removed: boolean }>
    readSpaceAgents(input: Tenant): Promise<RecordSpaceAgent[]>
    upsertSpaceAgent(input: Tenant & RecordSpaceAgent): Promise<RecordSpaceAgent>
    deleteSpaceAgent(input: Tenant & { name: string }): Promise<{ removed: boolean }>
    clientAddresses: RecordClientAddresses
    recordUrl: string
    noDestinationWriteCounter: Parameters<typeof registerRecordWriteTelemetry>[1]['counter']
    noDestinationWriteDatabase: Parameters<typeof registerRecordWriteTelemetry>[1]['database']
    allowedOrigins?: string[]
    auth: { handler(request: Request): Response | Promise<Response> }
    readSession(headers: Headers): Promise<RecordIdentity | null>
    readHealth(): Promise<{ ok: boolean; migrations: number }>
    readCommit(): string | undefined
    setActiveSpace(headers: Headers, spaceId: string): Promise<void>
    readRuns(
      input: Tenant & {
        limit: number
        before: RecordCursor | null
        project?: string
        agent?: string
        job?: string
        status?: string
      },
    ): Promise<RecordRun[]>
    readRunsWindow(
      input: Tenant & Omit<RecordRunsWindowInput, keyof Tenant>,
    ): Promise<RecordRunsWindow>
    readRun(input: Tenant & { id: string }): Promise<RecordRunDetail | null>
    readReviews(
      input: Tenant & { limit: number; before: RecordCursor | null },
    ): Promise<Record<string, unknown>[]>
    readReview(input: Tenant & { id: string }): Promise<Record<string, unknown> | null>
    readProjects(
      input: Tenant & {
        limit: number
        after: import('./record-cursor.ts').ProjectListCursor | null
      },
    ): Promise<RecordProject[]>
    upsertProject(
      input: Tenant & RecordProjectUpsertInput,
    ): Promise<{ id: string; name: string; revision?: number }>
    retireProject(input: Tenant & { id: string }): Promise<{ name: string; revision: number }>
    purgeProject(
      input: Tenant & { id: string; confirmation: string },
    ): Promise<RecordProjectPurgeResult>
    listDocs(input: Tenant & RecordDocListInput): Promise<RecordDocListEntry[]>
    listPublicDocs(input: { url: string }): Promise<PublicRecordDocTreeItem[]>
    readPublicDoc(input: { url: string; id: string }): Promise<PublicRecordDoc | null>
    searchPublicDocs(input: { url: string; query: string }): Promise<RecordDocSearchMatch[]>
    searchDocs(input: Tenant & RecordDocSearchInput): Promise<RecordDocSearchMatch[]>
    readDoc(input: Tenant & { id: string; audience?: DocAudience }): Promise<RecordDoc | null>
    readDocRevision(
      input: Tenant & { id: string; audience?: DocAudience },
    ): Promise<RecordDocRevision | null>
    listDocRevisions(
      input: Tenant & { id: string; audience?: DocAudience },
    ): Promise<RecordDocRevision[] | null>
    upsertDoc(
      input: Tenant & {
        scope: string
        subject: string | null
        slug: string
        title: string
        body: string
        delivery?: 'inject' | 'demand'
        projectName?: string | null
        reason: string
        author: string
        sessionId?: string | null
        forceInject?: string
        op?: RecordDocRevision['op']
        at?: string
        id?: string
        revisionId?: string
        expectedRevision?: string
        generator?: DocGenerator
      },
    ): Promise<{ id: string; revisionId: string; writeWarnings?: string[] }>
    reorderDocs(input: Tenant & RecordDocOrderInput): Promise<{ orderedIds: string[] }>
    importDoc(input: Tenant & RecordDocImportInput): Promise<{ id: string; revisionIds: string[] }>
    importCanon(input: Tenant & RecordCanonImportInput): Promise<RecordCanonImportResult>
    deleteDoc(
      input: Tenant & z.infer<typeof docWriteContextSchema> & { id: string },
    ): Promise<{ id: string; revisionId: string }>
    consumeDoc(
      input: Parameters<RecordApiDeps['deleteDoc']>[0],
    ): Promise<{ id: string; revisionId: string; alreadyConsumed: boolean }>
    restoreDoc(
      input: Tenant & {
        id: string
        revisionId: string
        reason: string
        author: string
        sessionId?: string | null
        expectedRevision?: string
      },
    ): Promise<{ id: string; revisionId: string }>
    renameDocSubject(
      input: Tenant & { from: string; to: string; count: number },
    ): Promise<{ docs: number; revisions: number }>
    countDocs(input: Tenant): Promise<{ docs: number; revisions: number }>
    countCacheRows(input: Tenant): Promise<RecordCacheCounts>
    upsertScore(
      input: Tenant &
        Omit<VerdictInput, 'scoredBy'> & {
          id: string
          scoredBy: string
        },
    ): Promise<void>
    voidRun(input: Tenant & { id: string; reason: string }): Promise<void>
    unvoidRun(input: Tenant & { id: string; note: string }): Promise<void>
    listScores(
      input: Tenant & {
        updatedSince?: string
        limit: number
        cursor: RecordCursor | null
      },
    ): Promise<RecordScore[]>
    countScores(input: Tenant): Promise<{ scores: number; voids: number }>
    upsertSnapshot(
      input: Tenant & { kind: SnapshotKind; machineId: string; payload: unknown },
    ): Promise<{ takenAt: string }>
    listSnapshots(
      input: Tenant & { limit: number; after: SnapshotListCursor | null },
    ): Promise<RecordSnapshot[]>
  } & RecordBoardDeps

const limitSchema = z.coerce.number().int().min(1).max(100).default(20)
const filterSchema = z.string().min(1).optional()
const snapshotKindSchema = z.enum(SNAPSHOT_KINDS)
const configScopeSchema = z.enum(CONFIG_SCOPES)
const expectedVersionSchema = z.number().int().positive()
const configBody = z.object({
  environment: z.string().min(1),
  scope: configScopeSchema,
  expectedRowVersion: expectedVersionSchema.nullable(),
})
const configDeleteBody = configBody
  .omit({ expectedRowVersion: true })
  .extend({ expectedRowVersion: expectedVersionSchema })
const wrapSchema = z.object({
  recipientKeyId: keyIdSchema,
  senderKeyId: keyIdSchema,
  enc: base64urlSchema,
  ciphertext: base64urlSchema,
})
const activeSpaceRemedy = `run \`${PLATFORM_SLUG} record space switch <slug>\` to select an active space`

const noSpace = (context: Context<ApiEnvironment>) =>
  context.json({ error: 'record session has no active space', remedy: activeSpaceRemedy }, 409)
const catalogueRoutes = [
  registerRecordLensRoutes,
  registerRecordPortRoutes,
  registerRecordWorkflowRoutes,
]
const registerRecordIdentityRoutes = (app: Hono<ApiEnvironment>, deps: Deps) => {
  app.get('/v1/whoami', (context) => context.json(context.get('identity')))
  registerRecordChangeRoute(app, deps)
}

const configAddress = z.object({
  environment: z.string().min(1),
  scope: configScopeSchema,
  projectId: idSchema.optional(),
})
const configList = z.object({ environment: z.string().min(1).optional() })
const configSecretList = configList.extend({
  provider: z.string().min(1).optional(),
  name: z
    .string()
    .optional()
    .transform((value) => (value === '' ? null : value)),
  limit: z.coerce.number().int().min(1).max(CONFIG_SECRETS_PAGE_LIMIT).optional(),
  after: z.string().uuid().optional(),
})
const docListQuery = z.object({
  scope: filterSchema,
  subject: z.string().optional(),
  slug: z.string().optional(),
  owner: z.union([z.literal(''), idSchema]).optional(),
  audience: z.enum(DOC_AUDIENCES).optional(),
  status: z.enum(DOC_STATUSES).optional(),
  delivery: z.enum(['inject', 'demand']).optional(),
  kind: z.enum(DOC_KINDS).optional(),
  updatedSince: z.string().datetime({ offset: true }).optional(),
  limit: limitSchema,
  cursor: z.string().optional(),
  includeDeleted: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
  acrossReadableSpaces: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
})
const docTarget = (scope: string, subject: string | null, ownerUserId: string | null) =>
  ({ kind: 'document', scope, subject, ownerUserId }) as const
const personalListTarget = (
  scope: string | undefined,
  subject: string | null | undefined,
  userId: string,
) =>
  scope !== undefined &&
  subject !== undefined &&
  isPersonalItem(userId, docTarget(scope, subject, userId))
    ? docTarget(scope, subject, userId)
    : null

function registerRecordIdentityMiddleware(app: Hono<ApiEnvironment>, deps: Deps): void {
  app.use('/v1/*', async (context, next) => {
    const identity = await deps.readSession(context.req.raw.headers)
    if (!identity)
      return context.json(
        {
          error: 'record authentication required',
          remedy: RECORD_SIGN_IN_REMEDY,
        },
        401,
      )
    context.set('identity', identity)
    await next()
  })
}

function writeTelemetryDeps(deps: Deps) {
  return {
    database: deps.noDestinationWriteDatabase,
    counter: deps.noDestinationWriteCounter,
  }
}

function refusingRequestTenant(
  context: Context<ApiEnvironment>,
  recordUrl: string,
  acrossReadableSpaces = false,
): Tenant | null {
  const route = context.req.path
  const nature =
    context.req.method === 'POST' && RECORD_API_POST_READ_ROUTES.has(route)
      ? 'read'
      : recordRequestNature(context.req.method)
  if (nature === 'write') recordDestinationlessWrite(context)
  const readKind = recordRequestReadKind(route, (name) => context.req.query(name))
  const tenant = requestTenant(
    context.get('identity'),
    context.get('destinationSpaceId'),
    nature,
    recordUrl,
    route,
    readKind,
    acrossReadableSpaces,
  )
  if (tenant && 'refused' in tenant) {
    const refusal =
      tenant.refused === 'cross-space-destination'
        ? recordCrossSpaceDestinationRefusal()
        : recordWriteSpaceRefusal()
    throw new HTTPException(refusal.status, {
      res: Response.json(refusal.body, { status: refusal.status }),
    })
  }
  return tenant
}

function registerRecordCoreRoutes(
  app: Hono<ApiEnvironment>,
  deps: Deps,
  ports: {
    scope(context: Context<ApiEnvironment>, acrossReadableSpaces?: boolean): Tenant | null
    noSpace: typeof noSpace
  },
): void {
  registerRecordContextItemRoutes(app, deps, ports)
  registerRecordSpaceAgentRoutes(app, deps, ports)
  registerSignedDocSearchRoute(app, deps, ports)
  registerRecordReadRoutes(app, deps, ports)
  registerRecordQuestionRoutes(app, deps, ports)
}

function maskedRecordApiApp(): Hono<ApiEnvironment> {
  const app = new Hono<ApiEnvironment>()
  registerRecordMaskWarnings(app)
  return app
}

async function listDocsResponse(
  context: Context<ApiEnvironment>,
  deps: Deps,
  scope: (context: Context<ApiEnvironment>, acrossReadableSpaces?: boolean) => Tenant | null,
) {
  const { docScope } = recordDocumentScopes({ scope, readDoc: deps.readDoc })
  const query = docListQuery.safeParse(context.req.query())
  if (!query.success) return context.json({ error: 'invalid doc list query' }, 400)
  const frontmatterOnly = context.req.queries('frontmatterOnly') ?? []
  const frontmatterRefusal = frontmatterOnlyRefusal(frontmatterOnly)
  if (frontmatterRefusal) return context.json({ error: frontmatterRefusal }, 400)
  const listTarget = personalListTarget(
    query.data.scope,
    query.data.subject === undefined ? undefined : query.data.subject || null,
    context.get('identity').user.id,
  )
  const tenant = listTarget
    ? docScope(context, listTarget)
    : scope(context, Boolean(query.data.acrossReadableSpaces))
  if (!tenant) return noSpace(context)
  let cursor: RecordCursor | null = null
  try {
    cursor = query.data.cursor ? decodeRecordCursor(query.data.cursor) : null
  } catch {
    return context.json({ error: 'invalid cursor' }, 400)
  }
  const entries = await deps.listDocs({
    ...tenant,
    scope: query.data.scope,
    subject: query.data.subject === undefined ? undefined : query.data.subject || null,
    slug: query.data.slug,
    owner: query.data.owner === undefined ? undefined : query.data.owner || null,
    audience: query.data.audience,
    status: query.data.status,
    delivery: query.data.delivery,
    kind: query.data.kind,
    updatedSince: query.data.updatedSince,
    limit: query.data.limit,
    cursor,
    includeDeleted: Boolean(query.data.includeDeleted),
    acrossReadableSpaces: Boolean(query.data.acrossReadableSpaces),
    frontmatterOnly,
  })
  return context.json(recordDocListPage(entries, query.data.limit))
}

export function recordApi(deps: Deps): Hono<ApiEnvironment> {
  const app = maskedRecordApiApp()
  app.onError((error, context) => {
    const refusal = renderRecordApiRefusal(context, error)
    if (refusal) return refusal
    if (error instanceof HTTPException) return error.getResponse()
    console.error(error)
    return context.text('Internal Server Error', 500)
  })
  registerRecordCors(app, deps.allowedOrigins)
  registerRecordAccessRoutes(app, {
    ...deps,
    readVersion: () => builtCommitResponse(deps.readCommit()),
  })
  registerPublicDocRoutes(app, deps)
  registerRecordIdentityMiddleware(app, deps)
  // The report route must follow the identity middleware that authenticates it.
  registerRecordWriteTelemetry(app, writeTelemetryDeps(deps))
  registerRecordRequestSpace(app)
  registerRecordIdentityRoutes(app, deps)
  registerRecordSessionRoutes(app, deps)
  app.put('/v1/active-space', async (context) => {
    const input = z
      .object({ spaceId: idSchema })
      .safeParse(await context.req.json().catch(() => null))
    if (!input.success) return context.json({ error: 'active space id must be a uuid' }, 400)
    try {
      await deps.setActiveSpace(context.req.raw.headers, input.data.spaceId)
      return context.json({ activeSpaceId: input.data.spaceId })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('is not a member of space')) return context.json({ error: message }, 403)
      throw error
    }
  })
  const scope = (context: Context<ApiEnvironment>, acrossReadableSpaces = false): Tenant | null =>
    refusingRequestTenant(context, deps.recordUrl, acrossReadableSpaces)
  const { docScope, docIdScope } = recordDocumentScopes({ scope, readDoc: deps.readDoc })
  registerRecordCoreRoutes(app, deps, { scope, noSpace })
  app.get('/v1/runs', async (context) => {
    const tenant = scope(context)
    if (!tenant) return noSpace(context)
    const query = z
      .object({
        limit: limitSchema,
        before: z.string().optional(),
        project: filterSchema,
        agent: filterSchema,
        job: filterSchema,
        status: filterSchema,
      })
      .safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid run list query' }, 400)
    let before: RecordCursor | null = null
    try {
      before = query.data.before ? decodeRecordCursor(query.data.before) : null
    } catch {
      return context.json({ error: 'invalid before cursor' }, 400)
    }
    const items = await deps.readRuns({ ...tenant, ...query.data, before })
    const hasMore = items.length > query.data.limit
    if (hasMore) items.pop()
    const last = items.at(-1)
    return context.json({
      items,
      nextCursor: hasMore && last ? encodeRecordCursor({ at: last.startedAt, id: last.id }) : null,
    })
  })
  app.get('/v1/runs/window', async (context) => {
    const tenant = scope(context)
    if (!tenant) return noSpace(context)
    const query = runsWindowQuery.safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid run window query' }, 400)
    return context.json(await deps.readRunsWindow({ ...tenant, ...query.data }))
  })
  app.get('/v1/runs/:id', async (context) => {
    const tenant = scope(context)
    if (!tenant) return noSpace(context)
    const id = idSchema.safeParse(context.req.param('id'))
    if (!id.success) return context.json({ error: 'run id must be a uuid' }, 400)
    const run = await deps.readRun({ ...tenant, id: id.data })
    return run ? context.json(run) : context.json({ error: 'run not found' }, 404)
  })
  app.get('/v1/reviews', async (context) => {
    const tenant = scope(context)
    if (!tenant) return noSpace(context)
    const query = z
      .object({ limit: limitSchema, before: z.string().optional() })
      .safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid review list query' }, 400)
    let before: RecordCursor | null = null
    try {
      before = query.data.before ? decodeRecordCursor(query.data.before) : null
    } catch {
      return context.json({ error: 'invalid before cursor' }, 400)
    }
    const items = await deps.readReviews({
      ...tenant,
      limit: query.data.limit,
      before,
    })
    const hasMore = items.length > query.data.limit
    if (hasMore) items.pop()
    const last = items.at(-1)
    return context.json({
      items,
      nextCursor:
        hasMore && last
          ? encodeRecordCursor({
              at: String(last.recordedAt),
              id: String(last.id),
            })
          : null,
    })
  })
  app.get('/v1/reviews/:id', async (context) => {
    const tenant = scope(context)
    if (!tenant) return noSpace(context)
    const id = idSchema.safeParse(context.req.param('id'))
    if (!id.success) return context.json({ error: 'review id must be a uuid' }, 400)
    const review = await deps.readReview({ ...tenant, id: id.data })
    return review ? context.json(review) : context.json({ error: 'review not found' }, 404)
  })
  const writeError = (context: Context<ApiEnvironment>, error: unknown) => {
    const refusal = renderRecordApiRefusal(context, error)
    if (refusal) return refusal
    throw error
  }
  registerRecordWriteRoutes(app, deps, { scope, docScope, noSpace, writeError })
  registerRecordDocReadRoutes(app, deps, { scope, docIdScope, noSpace, writeError })
  for (const register of catalogueRoutes) register(app, deps, { scope, noSpace })
  app.get('/v1/config/entries', async (context) => {
    const active = scope(context)
    if (!active) return noSpace(context)
    const query = configList.safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid config entry list query' }, 422)
    return context.json({
      items: await deps.listConfigEntries({ ...active, ...query.data }),
    })
  })
  app.get('/v1/config/entries/:key', async (context) => {
    const active = scope(context)
    if (!active) return noSpace(context)
    const query = configAddress.safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid config entry address' }, 422)
    const item = await deps.getConfigEntry({
      ...active,
      key: context.req.param('key'),
      ...query.data,
    })
    return item ? context.json(item) : context.json({ error: 'config entry not found' }, 404)
  })
  app.put('/v1/config/entries/:key', async (context) => {
    const active = scope(context)
    if (!active) return noSpace(context)
    const body = configBody
      .extend({ value: z.string() })
      .safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid config entry body' }, 422)
    try {
      return context.json(
        await deps.putConfigEntry({
          ...active,
          key: context.req.param('key'),
          ...body.data,
        }),
      )
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.delete('/v1/config/entries/:key', async (context) => {
    const active = scope(context)
    if (!active) return noSpace(context)
    const body = configDeleteBody.safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid config entry delete body' }, 422)
    try {
      await deps.deleteConfigEntry({
        ...active,
        key: context.req.param('key'),
        ...body.data,
      })
      return context.json({ deleted: true })
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.get('/v1/config/secrets', async (context) => {
    const active = scope(context)
    if (!active) return noSpace(context)
    const query = configSecretList.safeParse(context.req.query())
    if (!query.success)
      return context.json(
        {
          error: `config secret limit must be between 1 and ${CONFIG_SECRETS_PAGE_LIMIT}; send a smaller limit`,
        },
        400,
      )
    const limit = query.data.limit ?? CONFIG_SECRETS_PAGE_LIMIT
    const items = await deps.listConfigSecrets({
      ...active,
      ...query.data,
      limit,
      after: query.data.after ?? null,
    })
    const hasMore = items.length > limit
    if (hasMore) items.pop()
    const nextCursor = hasMore ? items.at(-1)!.id : null
    if (query.data.limit === undefined && query.data.after === undefined && nextCursor)
      return context.json(
        {
          error: 'config secret list exceeds the legacy response; upgrade the client to use paging',
        },
        409,
      )
    return context.json({ items, nextCursor })
  })
  app.get('/v1/config/secrets/:key', async (context) => {
    const active = scope(context)
    if (!active) return noSpace(context)
    const query = configAddress.safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid config secret address' }, 422)
    const item = await deps.getConfigSecret({
      ...active,
      key: context.req.param('key'),
      ...query.data,
    })
    return item
      ? context.json({ ...item, envelope: encoded(item.envelope) })
      : context.json({ error: 'config secret not found' }, 404)
  })
  /**
   * The envelope must be sealed for the NEW row version: expectedRowVersion + 1 on update,
   * or version 1 on create. The authenticated data binds that authoritative row_version.
   */
  app.put('/v1/config/secrets/:key', async (context) => {
    const active = scope(context)
    if (!active) return noSpace(context)
    const body = configSecretPutBody.safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid config secret body' }, 422)
    try {
      return context.json(
        await deps.putConfigSecret({
          ...active,
          ...body.data,
          key: context.req.param('key'),
          envelope: decoded(body.data.envelope),
        }),
      )
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.delete('/v1/config/secrets/:key', async (context) => {
    const active = scope(context)
    if (!active) return noSpace(context)
    const query = z.object({ projectId: idSchema.optional() }).safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid config secret address' }, 422)
    const body = configDeleteBody.safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid config secret delete body' }, 422)
    try {
      await deps.deleteConfigSecret({
        ...active,
        key: context.req.param('key'),
        ...query.data,
        ...body.data,
      })
      return context.json({ deleted: true })
    } catch (error) {
      return writeError(context, error)
    }
  })
  registerRecordCredentialRoutes(app, deps, { scope, noSpace })
  // The client identifies its machine key with the recipientKeyId query parameter.
  app.get('/v1/config/data-keys/current', async (context) => {
    const active = scope(context)
    if (!active) return noSpace(context)
    const query = z.object({ recipientKeyId: keyIdSchema }).safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid recipient key id' }, 422)
    const item = await deps.currentDataKey({ ...active, ...query.data })
    return item
      ? context.json({ ...item, wraps: item.wraps.map(jsonConfigWrap) })
      : context.json({ error: 'data key not found' }, 404)
  })
  app.get('/v1/config/data-keys', async (context) => {
    const active = scope(context)
    if (!active) return noSpace(context)
    return context.json({ items: await deps.listDataKeys(active) })
  })
  app.get('/v1/config/data-keys/:dekId', async (context) => {
    const active = scope(context)
    if (!active) return noSpace(context)
    const dekId = idSchema.safeParse(context.req.param('dekId'))
    const query = z.object({ recipientKeyId: keyIdSchema }).safeParse(context.req.query())
    if (!dekId.success || !query.success)
      return context.json({ error: 'invalid data key address' }, 422)
    const item = await deps.getDataKey({ ...active, dekId: dekId.data, ...query.data })
    return item
      ? context.json({ ...item, wraps: item.wraps.map(jsonConfigWrap) })
      : context.json({ error: 'data key not found' }, 404)
  })
  app.post('/v1/config/data-keys', async (context) => {
    const active = scope(context)
    if (!active) return noSpace(context)
    const body = z
      .object({
        dekId: idSchema,
        version: z.number().int().positive(),
        wraps: z.array(wrapSchema),
      })
      .safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid data key body' }, 422)
    try {
      return context.json(
        await deps.createDataKey({
          ...active,
          dekId: body.data.dekId,
          version: body.data.version,
          wraps: body.data.wraps.map(inputConfigWrap),
        }),
      )
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/config/data-keys/:dekId/wraps', async (context) => {
    const active = scope(context)
    if (!active) return noSpace(context)
    const dekId = idSchema.safeParse(context.req.param('dekId'))
    const body = z
      .object({ wraps: z.array(wrapSchema) })
      .safeParse(await context.req.json().catch(() => null))
    if (!dekId.success || !body.success)
      return context.json({ error: 'invalid data key wraps' }, 422)
    try {
      const added = await deps.addDataKeyWraps({
        ...active,
        dekId: dekId.data,
        wraps: body.data.wraps.map(inputConfigWrap),
      })
      return context.json({ added })
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/config/data-keys/:dekId/retire', async (context) => {
    const active = scope(context)
    if (!active) return noSpace(context)
    const dekId = idSchema.safeParse(context.req.param('dekId'))
    if (!dekId.success) return context.json({ error: 'invalid data key id' }, 422)
    try {
      await deps.retireDataKey({ ...active, dekId: dekId.data })
      return context.json({ retired: true })
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.delete('/v1/config/wraps/:recipientKeyId', async (context) => {
    const active = scope(context)
    if (!active) return noSpace(context)
    const recipientKeyId = keyIdSchema.safeParse(context.req.param('recipientKeyId'))
    if (!recipientKeyId.success) return context.json({ error: 'invalid recipient key id' }, 422)
    await deps.deleteDataKeyWraps({
      ...active,
      recipientKeyId: recipientKeyId.data,
    })
    return context.json({ deleted: true })
  })
  app.get('/v1/docs', (context) => listDocsResponse(context, deps, scope))
  app.put('/v1/docs', async (context) => {
    const body = recordDocUpsertSchema.safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid doc upsert' }, 400)
    const tenant = docScope(
      context,
      docTarget(body.data.scope, body.data.subject, body.data.owner ?? null),
    )
    if (!tenant) return noSpace(context)
    try {
      return context.json(await hostedDocUpsert(tenant, body.data, context.get('identity'), deps))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/docs/import', async (context) => {
    const body = recordDocImportSchema.safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid doc import' }, 400)
    const tenant = docScope(
      context,
      docTarget(body.data.doc.scope, body.data.doc.subject, body.data.doc.owner ?? null),
    )
    if (!tenant) return noSpace(context)
    try {
      return context.json(await deps.importDoc({ ...tenant, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/docs/canon/import', async (context) => {
    const body = recordCanonImportSchema.safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid canon import' }, 400)
    const tenant = docScope(
      context,
      docTarget(
        'canon',
        body.data.address.kind === 'user' ? null : body.data.address.subject,
        body.data.address.kind === 'user' ? context.get('identity').user.id : null,
      ),
    )
    if (!tenant) return noSpace(context)
    try {
      return context.json(await deps.importCanon({ ...tenant, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.delete('/v1/docs/:id', async (context) => {
    const id = idSchema.safeParse(context.req.param('id'))
    if (!id.success) return context.json({ error: 'doc id must be a uuid' }, 400)
    const tenant = await docIdScope(context, id.data)
    if (!tenant) return noSpace(context)
    const body = docWriteContextSchema.safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid doc delete' }, 400)
    try {
      return context.json(await deps.deleteDoc({ ...tenant, id: id.data, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/docs/:id/consume', async (context) => {
    const id = idSchema.safeParse(context.req.param('id'))
    if (!id.success) return context.json({ error: 'doc id must be a uuid' }, 400)
    const tenant = await docIdScope(context, id.data)
    if (!tenant) return noSpace(context)
    const body = docWriteContextSchema.safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid doc consume' }, 400)
    try {
      return context.json(await deps.consumeDoc({ ...tenant, id: id.data, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/docs/:id/restore', async (context) => {
    const id = idSchema.safeParse(context.req.param('id'))
    if (!id.success) return context.json({ error: 'doc id must be a uuid' }, 400)
    const tenant = await docIdScope(context, id.data)
    if (!tenant) return noSpace(context)
    const body = docWriteContextSchema
      .extend({
        revisionId: z.string().uuid(),
      })
      .safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid doc restore' }, 400)
    try {
      return context.json(await deps.restoreDoc({ ...tenant, id: id.data, ...body.data }))
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.get('/v1/scores', async (context) => {
    const tenant = scope(context)
    if (!tenant) return noSpace(context)
    const query = z
      .object({
        updatedSince: z.string().datetime({ offset: true }).optional(),
        limit: limitSchema,
        cursor: z.string().optional(),
      })
      .safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid score list query' }, 400)
    let cursor: RecordCursor | null = null
    try {
      cursor = query.data.cursor ? decodeRecordCursor(query.data.cursor) : null
    } catch {
      return context.json({ error: 'invalid cursor' }, 400)
    }
    const items = await deps.listScores({
      ...tenant,
      updatedSince: query.data.updatedSince,
      limit: query.data.limit,
      cursor,
    })
    return context.json(
      pageRecordItems(items, query.data.limit, (item) => ({
        at: item.updatedAt,
        id: item.runId,
      })),
    )
  })
  app.put('/v1/runs/:id/score', async (context) => {
    const tenant = scope(context)
    if (!tenant) return noSpace(context)
    const id = idSchema.safeParse(context.req.param('id'))
    if (!id.success) return context.json({ error: 'run id must be a uuid' }, 400)
    const body = VERDICT_INPUT_SCHEMA.omit({ scoredBy: true })
      .extend({ scoredBy: z.string().min(1).optional() })
      .safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid score upsert' }, 400)
    try {
      await deps.upsertScore({ ...tenant, id: id.data, ...body.data, scoredBy: tenant.userId })
      return context.json({ ok: true })
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/runs/:id/void', async (context) => {
    const tenant = scope(context)
    if (!tenant) return noSpace(context)
    const id = idSchema.safeParse(context.req.param('id'))
    if (!id.success) return context.json({ error: 'run id must be a uuid' }, 400)
    const body = z
      .object({
        reason: z.string().min(1).default(VOID_EXCLUSION_REASON),
      })
      .safeParse(await context.req.json().catch(() => ({})))
    if (!body.success) return context.json({ error: 'invalid void' }, 400)
    try {
      await deps.voidRun({ ...tenant, id: id.data, reason: body.data.reason })
      return context.json({ ok: true })
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.post('/v1/runs/:id/unvoid', async (context) => {
    const tenant = scope(context)
    if (!tenant) return noSpace(context)
    const id = idSchema.safeParse(context.req.param('id'))
    if (!id.success) return context.json({ error: 'run id must be a uuid' }, 400)
    const body = z
      .object({ note: z.string().trim().min(1) })
      .safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid unvoid: note is required' }, 400)
    try {
      await deps.unvoidRun({ ...tenant, id: id.data, note: body.data.note })
      return context.json({ ok: true })
    } catch (error) {
      return writeError(context, error)
    }
  })
  app.put('/v1/snapshots/:kind', async (context) => {
    const tenant = scope(context)
    if (!tenant) return noSpace(context)
    const kind = snapshotKindSchema.safeParse(context.req.param('kind'))
    if (!kind.success) return context.json({ error: 'invalid snapshot kind' }, 400)
    const body = z
      .object({ machineId: z.string().uuid(), payload: z.json() })
      .safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid snapshot' }, 400)
    const bytes = new TextEncoder().encode(JSON.stringify(body.data.payload)).byteLength
    if (bytes > SNAPSHOT_MAX_BYTES) {
      return context.json({ error: `snapshot payload exceeds ${SNAPSHOT_MAX_BYTES} bytes` }, 413)
    }
    return context.json(await deps.upsertSnapshot({ ...tenant, kind: kind.data, ...body.data }))
  })
  app.get('/v1/snapshots', async (context) => {
    const tenant = scope(context)
    if (!tenant) return noSpace(context)
    const parsed = z
      .object({
        limit: z.coerce.number().int().min(1).max(RECORD_SNAPSHOTS_PAGE_LIMIT).optional(),
        after: z.string().optional(),
      })
      .safeParse(context.req.query())
    if (!parsed.success)
      return context.json(
        {
          error: `snapshot limit must be between 1 and ${RECORD_SNAPSHOTS_PAGE_LIMIT}; send a smaller limit`,
        },
        400,
      )
    let after: SnapshotListCursor | null = null
    try {
      after = parsed.data.after ? decodeSnapshotListCursor(parsed.data.after) : null
    } catch {
      return context.json({ error: 'snapshot after cursor is invalid; restart without after' }, 400)
    }
    const limit = parsed.data.limit ?? RECORD_SNAPSHOTS_PAGE_LIMIT
    const items = await deps.listSnapshots({ ...tenant, limit, after })
    const hasMore = items.length > limit
    if (hasMore) items.pop()
    const last = items.at(-1)
    const nextCursor =
      hasMore && last
        ? encodeSnapshotListCursor({ kind: last.kind, machineId: last.machineId })
        : null
    if (parsed.data.limit === undefined && parsed.data.after === undefined && nextCursor)
      return context.json(
        { error: 'snapshot list exceeds the legacy response; upgrade the client to use paging' },
        409,
      )
    return context.json({ items, nextCursor })
  })
  return app
}
