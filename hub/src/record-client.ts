import { TRPCError } from '@trpc/server'
import { z } from 'zod'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { CONTEXT_ITEM_KINDS } from '../../shared/context-item-vocabulary.ts'
import {
  CREDENTIAL_BINDINGS,
  CREDENTIAL_ENVIRONMENTS,
  CREDENTIAL_MODES,
  CREDENTIAL_PAYERS,
  CREDENTIAL_SLUG_PATTERN,
} from '../../shared/credential.ts'
import {
  DOC_KINDS,
  DOC_STATUSES,
  type DocAudience,
  type DocAudiences,
  type DocForm,
  type DocKind,
  type DocStatus,
  hostedDocAudiences,
} from '../../shared/docs.ts'
import { hostedJsonFailureMessage, type JsonBodyResult, jsonBody } from '../../shared/http-json.ts'
import { installationIdentity } from '../../shared/install-root.ts'
import type { MachineRef } from '../../shared/machine-label.ts'
import {
  HarnessHealthSchema,
  OrchAgentDefinitionSchema,
  OrchBlockersSchema,
  OrchStateSchema,
} from '../../shared/orch-contract.ts'
import { resolveRecordApiUrl } from '../../shared/record-api-url.ts'
import { tracedRecordFetch } from '../../shared/record-call-trace.ts'
import { RecordProjectsSchema } from '../../shared/record-project-contract.ts'
import { hostedRequestSafety, hostedRequestSafetyStatement } from '../../shared/record-remedies.ts'
import { recordRequestHeaders } from '../../shared/record-request-headers.ts'
import { RECORD_CONTEXT_ITEMS_ROUTE } from '../../shared/record-routes.ts'
import type { RunDetailReviewLens } from '../../shared/review-presentation.ts'
import { SubjectOutputSchema } from '../../shared/subjects.ts'
import {
  ArticleDocFieldsSchema,
  DocSchema,
  DocSearchMatchSchema,
  DocTreeItemSchema,
  DocTreeSchema,
} from './doc-contract.ts'
import { recordBigintSchema } from './record-bigint.ts'
import { recordBoardClient } from './record-board-client.ts'
import { type RecordClientOptions, recordWriteDestinationHeaders } from './record-client-options.ts'

function runningVersion(): string {
  const identity = installationIdentity(import.meta.dir, process.env)
  return identity.kind === 'distribution' ? identity.manifest.version : identity.version
}

export function requiredRecordApiUrl(): string {
  return resolveRecordApiUrl()
}

const RECORD_REQUEST_DEADLINE_MS = 30_000

const scoreSchema = z
  .object({
    delivery: z.enum(['none', 'partial', 'full']),
    quality: z.enum(['wrong', 'mixed', 'right']).nullable(),
    fidelity: z.enum(['drifted', 'partial', 'faithful']).nullable(),
    scoredAt: z.string(),
    note: z.string().nullable().optional(),
    scoredBy: z.string().optional(),
    runId: z.string().optional(),
    updatedAt: z.string().optional(),
  })
  .nullable()

const scoreInputSchema = z.object({
  delivery: z.enum(['none', 'partial', 'full']),
  quality: z.enum(['wrong', 'mixed', 'right']).nullable(),
  fidelity: z.enum(['drifted', 'partial', 'faithful']).nullable(),
  note: z.string().nullable(),
  scoredAt: z.string().datetime({ offset: true }),
})
const voidInputSchema = z.object({ reason: z.string().min(1) })
const verdictResponseSchema = z.object({ ok: z.literal(true) })
export const memberPermission = z.enum(['read', 'write'])
const configAccessListSchema = z.object({
  items: z.array(
    z.object({
      email: z.string(),
      role: z.string(),
      permission: memberPermission,
      configAccess: z.boolean(),
    }),
  ),
})
const configAccessGrantSchema = z.object({ granted: z.literal(true) })
const memberPermissionSchema = z.object({ permission: memberPermission })
const configAccessWithdrawSchema = z.object({
  revokedMachineKeyIds: z.array(z.string()),
  readableSecretKeys: z.array(z.string()),
})

const machineRefSchema: z.ZodType<MachineRef> = z.object({
  id: z.string().uuid(),
  shortName: z.string().nullable(),
  displayName: z.string().nullable(),
})

const runSchema = z.object({
  id: z.string().uuid(),
  // A hosted API older than this client omits the machine fields.
  number: z.number().nullable().default(null),
  machine: machineRefSchema.nullable().default(null),
  machineLabel: z.string().nullable().default(null),
  spaceId: z.string().uuid(),
  spaceName: z.string(),
  projectName: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  agent: z.string(),
  job: z.string(),
  status: z.string(),
  latencyMs: recordBigintSchema.nullable(),
  promptHead: z.string(),
  taskKey: z.string().nullable(),
  failureKind: z.string().nullable(),
  vendorTokens: recordBigintSchema.nullable(),
  vendorCostUsd: z.number().nullable(),
  label: z.string().nullable(),
  lens: z.string().nullable(),
  parentRunId: z.string().nullable(),
  turn: z.number(),
  evidenceExcluded: z.string().nullable(),
  probe: z.boolean(),
  score: scoreSchema,
})

const runWindowSchema = z.object({
  items: z.array(runSchema),
  matched: z.number(),
  offset: z.number(),
  limit: z.union([z.literal(25), z.literal(50), z.literal(100)]),
  facets: z.object({ agents: z.array(z.string()), projects: z.array(z.string()) }),
  totals: z.object({
    runs: z.number(),
    scored: z.number(),
    voided: z.number(),
    failed: z.number(),
  }),
  vendors: z.array(
    z.object({ agent: z.string(), tokens: z.number().nullable(), runs: z.number() }),
  ),
  unscored: z.number(),
  live: z.array(runSchema),
})

const runDetailReviewFindingSchema = z.object({
  id: z.string(),
  reviewId: z.string(),
  reviewLensId: z.string(),
  ordinal: z.number(),
  severity: z.string(),
  location: z.string(),
  evidence: z.string(),
  proposedCorrection: z.string(),
  disposition: z.string().nullable(),
  rejectionCategory: z.string().nullable(),
  triagedSeverity: z.string().nullable(),
  triagedAt: z.string().nullable(),
})

const runDetailReviewLensSchema: z.ZodType<RunDetailReviewLens> = z.object({
  id: z.string(),
  reviewId: z.string(),
  runId: z.string(),
  reviewNumber: z.number().nullable(),
  reviewProjectId: z.string().nullable(),
  recordedAt: z.string(),
  completedAt: z.string().nullable(),
  tier: z.number().nullable(),
  patchId: z.string().nullable(),
  commitMessage: z.string().nullable(),
  lens: z.string(),
  agent: z.string(),
  model: z.string().nullable(),
  treeInspected: z.string().nullable(),
  reviewedTree: z.string().nullable(),
  standardsRead: z.array(z.unknown()),
  filesCovered: z.array(z.unknown()),
  commandsRun: z.array(z.unknown()),
  couldNotVerify: z.array(z.unknown()),
  mcpTools: z.array(z.unknown()),
  docsRead: z.array(z.unknown()),
  substitutes: z.array(z.unknown()),
  reproduced: z.string().nullable(),
  coverage: z.string().nullable(),
  limits: z.string().nullable(),
  overlap: z.string().nullable(),
  findings: z.array(runDetailReviewFindingSchema),
})

export const recordRunDetailSchema = runSchema.passthrough().extend({
  machineId: z.string().uuid(),
  promptBytes: recordBigintSchema,
  error: z.string().nullable(),
  reviews: z.array(runDetailReviewLensSchema),
})

const contextItemsSchema = z.array(
  z.object({
    id: z.string(),
    kind: z.enum(CONTEXT_ITEM_KINDS),
    body: z.string(),
    updatedAt: z.string(),
  }),
)

const whoamiSchema = z.object({
  user: z.object({ id: z.string() }).passthrough(),
  activeSpaceId: z.string().nullable(),
  personalSpaceId: z.string().nullable(),
  memberships: z.array(z.record(z.string(), z.unknown())),
})

const reviewListItemSchema = z
  .object({
    id: z.string().uuid(),
    spaceId: z.string().uuid(),
    spaceName: z.string(),
    recordedAt: z.string(),
    projectName: z.string().nullable().optional(),
    completedAt: z.string().nullable().optional(),
    tier: z.number().nullable().optional(),
    lensCount: z.number().optional(),
    findingCount: z.number().optional(),
  })
  .passthrough()

const reviewListSchema = z.object({
  items: z.array(reviewListItemSchema),
  nextCursor: z.string().nullable(),
})

const reviewDetailSchema = reviewListItemSchema.extend({
  lenses: z.array(runDetailReviewLensSchema),
})

const releaseSchema = z.object({
  id: z.string().uuid(),
  rung: z.string(),
  candidateCommit: z.string(),
  trunk: z.string().nullable(),
  trunkTip: z.string().nullable(),
  commitsBehindTrunk: z.number().int().nullable(),
  behindTrunkReason: z.string().nullable(),
  liveCommitBefore: z.string().nullable(),
  liveCommitAfter: z.string().nullable(),
  rollback: z.boolean(),
  rollbackReason: z.string().nullable(),
  actor: z.string(),
  sessionId: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  liveMatchesCandidate: z.boolean().nullable(),
  warning: z.string().nullable(),
})

const releaseListSchema = z.object({
  items: z.array(releaseSchema),
  nextCursor: z.string().nullable(),
})

const latestReleaseListSchema = z.object({
  items: z.array(
    z.object({
      rung: z.string(),
      lastGood: releaseSchema.nullable(),
      latestAttempt: releaseSchema.nullable(),
    }),
  ),
})

type RecordRunWindowInput = {
  hours: 24 | 48 | 168 | 720
  agent: string
  project: string
  offset: number
  limit: 25 | 50 | 100
  search: string
}

type RecordReviewListInput = {
  limit?: number
  cursor?: string
}

type RecordReleaseListInput = RecordReviewListInput & { projectId: string }

const jobSchema = z.object({
  name: z.string(),
  what: z.string(),
  needs: z.record(z.string(), z.boolean()),
  prefer: z.array(z.string()),
  contextTokens: z.number(),
  timeoutMs: z.number().nullable(),
  findings: z.boolean(),
})

const snapshotBase = {
  id: z.string().uuid(),
  machineId: z.string().uuid(),
  machine: machineRefSchema.nullable().default(null),
  takenAt: z.string().datetime({ offset: true }),
}

const snapshotSchema = z.discriminatedUnion('kind', [
  z.object({ ...snapshotBase, kind: z.literal('state'), payload: OrchStateSchema }),
  z.object({ ...snapshotBase, kind: z.literal('blockers'), payload: OrchBlockersSchema }),
  z.object({ ...snapshotBase, kind: z.literal('health'), payload: HarnessHealthSchema }),
  z.object({ ...snapshotBase, kind: z.literal('jobs'), payload: z.array(jobSchema) }),
  z.object({
    ...snapshotBase,
    kind: z.literal('agents'),
    payload: z.array(OrchAgentDefinitionSchema),
  }),
])

function snapshotKind(value: unknown) {
  if (!value || typeof value !== 'object') return 'unknown'
  const kind = (value as Record<string, unknown>).kind
  return typeof kind === 'string' ? kind : 'unknown'
}

function snapshotIssue(value: unknown, issue: z.core.$ZodIssue) {
  const path = issue.path.map(String).join('.') || '(root)'
  return `${snapshotKind(value)} snapshot ignored: ${path} ${issue.message}`
}

const snapshotsSchema = z.object({ items: z.array(z.unknown()) }).transform(({ items }) => {
  const accepted: z.infer<typeof snapshotSchema>[] = []
  const ignored: string[] = []
  for (const item of items) {
    const parsed = snapshotSchema.safeParse(item)
    if (parsed.success) accepted.push(parsed.data)
    else ignored.push(...parsed.error.issues.map((issue) => snapshotIssue(item, issue)))
  }
  return { items: accepted, ignored }
})

/** A hosted response may still carry the retired audience while a deploy is in flight. */
const hostedDocAudiencesSchema = z
  .array(z.string())
  .nonempty()
  .transform((audiences, context) => {
    try {
      return hostedDocAudiences(audiences)
    } catch (error) {
      context.addIssue({ code: 'custom', message: (error as Error).message })
      return z.NEVER
    }
  })
const hostedDocSearchSchema = z.object({
  items: z.array(DocSearchMatchSchema.extend({ audiences: hostedDocAudiencesSchema })),
})

const docSchema = DocSchema.extend({
  bodyTrimmed: z.boolean().default(false),
  audiences: hostedDocAudiencesSchema,
  id: z.string().uuid(),
  spaceId: z.string().uuid(),
  spaceName: z.string(),
  scope: z.string(),
  subject: z.string().nullable(),
  owner: z.string().uuid().nullable(),
  delivery: z.enum(['inject', 'demand']),
  latestRevisionId: z.string().uuid().nullable().default(null),
  parentId: z.string().uuid().nullable().default(null),
  position: z.number().int().default(0),
  status: z.enum(DOC_STATUSES).default('current'),
  kind: z.enum(DOC_KINDS),
  replacementSlug: z.string().nullable().default(null),
  summary: z.string().default(''),
  featured: z.boolean().default(false),
  projectName: z.string().nullable(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
  deletedAt: z.string().datetime({ offset: true }).nullable(),
}).extend(ArticleDocFieldsSchema.shape)

const unreadableRecordDocSchema = z.object({ id: z.string().uuid(), reason: z.string() })
const docsSchema = z.object({
  items: z.array(docSchema),
  unreadable: z.array(unreadableRecordDocSchema).default([]),
  nextCursor: z.string().nullable(),
})
const subjectsSchema = z.object({
  items: z.array(SubjectOutputSchema),
  nextCursor: z.string().nullable(),
})

const publicDocTreeItemSchema = DocTreeItemSchema.extend({
  audiences: hostedDocAudiencesSchema,
}).transform((doc) => ({
  ...doc,
  summary: doc.summary ?? '',
  featured: doc.featured ?? false,
}))
const publicDocSchema = publicDocTreeItemSchema
  .and(z.object({ body: z.string() }))
  .transform((doc) => DocSchema.parse(doc))
const publicDocsSchema = z
  .object({ items: z.array(publicDocTreeItemSchema) })
  .transform((value) => DocTreeSchema.parse(value))

const docRevisionSchema = z
  .object({
    id: z.string().uuid(),
    docId: z.string().uuid(),
    scope: z.string(),
    subject: z.string().nullable(),
    owner: z.string().uuid().nullable(),
    slug: z.string(),
    op: z.enum(['create', 'set', 'consume', 'delete', 'restore', 'import', 'backfill']),
    title: z.string(),
    body: z.string(),
    withheldForAudience: z.boolean(),
    delivery: z.enum(['inject', 'demand']),
    audiences: hostedDocAudiencesSchema,
    parentId: z.string().uuid().nullable().default(null),
    position: z.number().int().default(0),
    status: z.enum(DOC_STATUSES).default('current'),
    kind: z.enum(DOC_KINDS),
    replacementSlug: z.string().nullable().default(null),
    author: z.string(),
    authorName: z.string().nullable(),
    reason: z.string(),
    sessionId: z.string().nullable(),
    at: z.string().datetime({ offset: true }),
  })
  .extend(ArticleDocFieldsSchema.shape)

const docRevisionsSchema = z.object({ items: z.array(docRevisionSchema) })

type RecordDocListInput = {
  scope?: string
  subject?: string
  slug?: string
  owner?: string | null
  audience?: DocAudience
  status?: DocStatus
  kind?: DocKind
  limit?: number
  cursor?: string
  acrossReadableSpaces?: boolean
}

const docWriteResultSchema = z.object({ id: z.string().uuid(), revisionId: z.string().uuid() })
const docOrderResultSchema = z.object({ orderedIds: z.array(z.string().uuid()) })
const deletedResultSchema = z.object({ id: z.string().uuid(), revisionId: z.string().uuid() })
const configEntrySchema = z.object({
  key: z.string(),
  environment: z.string(),
  scope: z.enum(['user', 'space']),
  value: z.string(),
  rowVersion: z.number().int().positive(),
  updatedAt: z.string().datetime({ offset: true }),
})
/** The environment the hub configuration entry screens read and write. */
const DEFAULT_CONFIG_ENVIRONMENT = 'default'
/** A sealed secret's metadata; the listing carries no value and no envelope. */
const configSecretSchema = z.object({
  key: z.string(),
  environment: z.string(),
  scope: z.enum(['user', 'space']),
  projectId: z.string().nullable(),
  provider: z.string().nullable(),
  name: z.string().nullable(),
  type: z.string().nullable(),
  hint: z.string().nullable(),
  mode: z.enum(CREDENTIAL_MODES).nullable(),
  reachSpaceIds: z.array(z.string().uuid()).nullable().default(null),
  updatedAt: z.string().datetime({ offset: true }),
})
export const credentialPreferenceIdentitySchema = z.object({
  projectId: z.string().uuid().nullable(),
  provider: z.string().regex(CREDENTIAL_SLUG_PATTERN),
  name: z.string().regex(CREDENTIAL_SLUG_PATTERN).nullable(),
  type: z.string().regex(CREDENTIAL_SLUG_PATTERN),
  mode: z.enum(CREDENTIAL_MODES),
  environment: z.enum(CREDENTIAL_ENVIRONMENTS),
})
const credentialPreferenceSchema = credentialPreferenceIdentitySchema.extend({
  payer: z.enum(CREDENTIAL_PAYERS),
  binding: z.enum(CREDENTIAL_BINDINGS),
  updatedAt: z.string().datetime({ offset: true }),
})
const settingsPermissionResultSchema = z.object({
  revision: z.string().uuid(),
  permissions: z.object({
    allow: z.array(z.string()),
    ask: z.array(z.string()),
    deny: z.array(z.string()),
  }),
})
const settingsAutoModeResultSchema = z.object({
  revision: z.string().uuid(),
  autoMode: z.object({
    allow: z.array(z.string()),
    soft_deny: z.array(z.string()),
    hard_deny: z.array(z.string()),
    environment: z.array(z.string()),
  }),
})

export type RecordDoc = z.infer<typeof docSchema>
export type RecordConfigEntry = z.infer<typeof configEntrySchema>

function mappedNotFoundMessage(result: JsonBodyResult, path: string, error: string): string {
  if (!result.ok && path.startsWith('/v1/board/'))
    return 'the hosted record does not serve the message board yet'
  return error
}

function mappedError(status: number, result: JsonBodyResult, path: string): TRPCError {
  const body = result.ok ? result.value : null
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const error =
    typeof record.error === 'string'
      ? record.error
      : !result.ok
        ? hostedJsonFailureMessage(result)
        : `record API ${status}`
  const remedy = typeof record.remedy === 'string' ? record.remedy : undefined
  if (status === 401) return new TRPCError({ code: 'UNAUTHORIZED', message: remedy ?? error })
  if (status === 403) return new TRPCError({ code: 'FORBIDDEN', message: error })
  if (status === 429) return new TRPCError({ code: 'TOO_MANY_REQUESTS', message: error })
  if (status === 409) return new TRPCError({ code: 'CONFLICT', message: error })
  if (status === 404)
    return new TRPCError({
      code: 'NOT_FOUND',
      message: mappedNotFoundMessage(result, path, error),
    })
  if (status === 400) return new TRPCError({ code: 'BAD_REQUEST', message: error })
  return new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: error })
}

function query(path: string, params: Record<string, string | number | undefined>) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue
    search.set(key, String(value))
  }
  const encoded = search.toString()
  return encoded ? `${path}?${encoded}` : path
}

async function request<T>(
  options: RecordClientOptions,
  path: string,
  schema: z.ZodType<T>,
  init: RequestInit = {},
): Promise<T> {
  const deadlineMs = options.requestDeadlineMs ?? RECORD_REQUEST_DEADLINE_MS
  const controller = new AbortController()
  const headers = recordRequestHeaders({ bearerToken: options.bearerToken, headers: init.headers })
  if (options.headers.cookie) headers.set('Cookie', options.headers.cookie)
  if (options.headers.authorization) headers.set('Authorization', options.headers.authorization)
  headers.set('user-agent', `${PLATFORM_SLUG}/${runningVersion()}`)
  const url = `${options.baseUrl.replace(/\/$/, '')}${path}`
  const fetchImpl = options.fetch ?? globalThis.fetch
  const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
  const startedAt = Date.now()
  const safety = hostedRequestSafety(init.method)
  const retry = safety === 'probe' ? '; retry,' : ','
  const retryStatement = `${hostedRequestSafetyStatement(safety)}${retry} and if it stalls again`
  const timeoutError = () =>
    new TRPCError({
      code: 'TIMEOUT',
      message: `the hosted record API did not answer ${path} within ${Date.now() - startedAt} ms; ${retryStatement} check the hosted API health and report the path`,
    })
  let timeout: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      reject(timeoutError())
      controller.abort()
    }, deadlineMs)
  })
  try {
    return await Promise.race([
      (async () => {
        const response = await tracedRecordFetch(
          url,
          { ...init, headers, signal },
          fetchImpl as typeof fetch,
        )
        const result = await jsonBody(response, url)
        const body = result.ok ? result.value : null
        if (!response.ok) throw mappedError(response.status, result, path)
        if (!result.ok)
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: hostedJsonFailureMessage(result),
          })
        const parsed = schema.safeParse(body)
        if (!parsed.success) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'record API returned an invalid body',
          })
        }
        return parsed.data
      })(),
      expired,
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

function publicRequest<T>(
  options: RecordClientOptions,
  path: string,
  schema: z.ZodType<T>,
): Promise<T> {
  return request({ ...options, headers: {} }, path, schema)
}

type RecordDocSearchInput = {
  query: string
  scope?: string
  subject?: string
  audience?: DocAudience
  includeDrafts?: boolean
  includeWorking?: boolean
  acrossReadableSpaces?: boolean
}

type RecordPutDocInput = {
  scope: string
  subject: string | null
  owner?: string | null
  slug: string
  title: string
  body: string
  delivery?: 'inject' | 'demand'
  audiences?: DocAudiences
  status?: DocStatus
  parentRecordId?: string | null
  form?: DocForm | null
  articleSubjectId?: string | null
  relatedSubjectIds?: string[]
  sourceFiles?: string[]
  reason: string
  author: string
  expectedRevision?: string
}

type RecordDocOrderInput = {
  scope: string
  subject: string | null
  parentId: string | null
  orderedIds: string[]
}

function recordDocSearch(options: RecordClientOptions, input: RecordDocSearchInput) {
  return request(
    options,
    query('/v1/docs/search', {
      q: input.query,
      scope: input.scope,
      subject: input.subject,
      audience: input.audience,
      includeDrafts: input.includeDrafts ? 'true' : undefined,
      includeWorking: input.includeWorking ? 'true' : undefined,
      acrossReadableSpaces: input.acrossReadableSpaces ? 'true' : undefined,
    }),
    hostedDocSearchSchema,
  )
}

function reorderRecordDocs(
  options: RecordClientOptions,
  input: RecordDocOrderInput,
  destinationSpaceId: string,
) {
  return request(options, '/v1/docs/order', docOrderResultSchema, {
    method: 'PUT',
    headers: recordRequestHeaders({
      destinationSpaceId,
      headers: { 'content-type': 'application/json' },
    }),
    body: JSON.stringify(input),
  })
}

function putRecordDoc(
  options: RecordClientOptions,
  input: RecordPutDocInput,
  destinationSpaceId: string,
) {
  return request(options, '/v1/docs', docWriteResultSchema, {
    method: 'PUT',
    headers: recordRequestHeaders({
      destinationSpaceId,
      headers: { 'content-type': 'application/json' },
    }),
    body: JSON.stringify(input),
  })
}

async function recordSubjects(
  options: RecordClientOptions,
  input: { project: string; includeRetired?: boolean },
  destinationSpaceId: string,
) {
  const items: z.infer<typeof SubjectOutputSchema>[] = []
  let cursor: string | undefined
  do {
    const page = await request(
      options,
      query('/v1/subjects', {
        project: input.project,
        includeRetired: input.includeRetired ? 'true' : undefined,
        limit: 500,
        cursor,
      }),
      subjectsSchema,
      { headers: recordRequestHeaders({ destinationSpaceId }) },
    )
    items.push(...page.items)
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  return items
}

function recordSettingsClient(options: RecordClientOptions) {
  return {
    settingsPermission: (
      input: {
        target: { kind: 'user' } | { kind: 'project'; project: string }
        list: 'allow' | 'ask' | 'deny'
        rule: string
        operation: 'add' | 'remove'
        reason: string
        expectedRevision: string
      },
      spaceId: string,
    ) =>
      request(options, '/v1/settings/permission', settingsPermissionResultSchema, {
        method: 'POST',
        headers: recordWriteDestinationHeaders(spaceId),
        body: JSON.stringify(input),
      }),
    settingsAutoMode: (
      input: {
        target: { kind: 'user' } | { kind: 'project'; project: string }
        list: 'allow' | 'soft_deny' | 'hard_deny' | 'environment'
        rule: string
        operation: 'add' | 'remove'
        reason: string
        expectedRevision: string
      },
      spaceId: string,
    ) =>
      request(options, '/v1/settings/auto-mode', settingsAutoModeResultSchema, {
        method: 'POST',
        headers: recordWriteDestinationHeaders(spaceId),
        body: JSON.stringify(input),
      }),
  }
}

/** The hub's config entries and sealed secret metadata; secrets never carry a value or envelope. */
function recordConfigClient(options: RecordClientOptions) {
  return {
    configEntries: () =>
      request(
        options,
        query('/v1/config/entries', { environment: DEFAULT_CONFIG_ENVIRONMENT }),
        z.object({ items: z.array(configEntrySchema) }),
      ).then(({ items }) => items),
    putConfigEntry: (
      key: string,
      input: {
        scope: 'user' | 'space'
        value: string
        expectedRowVersion: number | null
      },
      spaceId: string,
    ) =>
      request(options, `/v1/config/entries/${encodeURIComponent(key)}`, configEntrySchema, {
        method: 'PUT',
        headers: recordWriteDestinationHeaders(spaceId),
        body: JSON.stringify({ ...input, environment: DEFAULT_CONFIG_ENVIRONMENT }),
      }),
    deleteConfigEntry: (
      key: string,
      input: { scope: 'user' | 'space'; expectedRowVersion: number },
      spaceId: string,
    ) =>
      request(
        options,
        `/v1/config/entries/${encodeURIComponent(key)}`,
        z.object({ deleted: z.literal(true) }),
        {
          method: 'DELETE',
          headers: recordWriteDestinationHeaders(spaceId),
          body: JSON.stringify({ ...input, environment: DEFAULT_CONFIG_ENVIRONMENT }),
        },
      ),
    projects: (spaceId?: string) =>
      request(options, '/v1/projects', RecordProjectsSchema, spaceDestination(spaceId)),
    // The listing spans every environment because typed credentials live under local.
    configSecrets: (spaceId?: string) =>
      request(
        options,
        '/v1/config/secrets',
        z.object({ items: z.array(configSecretSchema) }),
        spaceDestination(spaceId),
      ).then(({ items }) => items),
    credentialPreferences: (spaceId?: string) =>
      request(
        options,
        '/v1/config/credential-preferences',
        z.object({ items: z.array(credentialPreferenceSchema) }),
        spaceDestination(spaceId),
      ).then(({ items }) => items),
    clearCredentialPreference: (
      input: z.input<typeof credentialPreferenceIdentitySchema>,
      spaceId: string,
    ) =>
      request(
        options,
        '/v1/config/credential-preferences',
        z.object({ deleted: z.literal(true) }),
        {
          method: 'DELETE',
          headers: recordWriteDestinationHeaders(spaceId),
          body: JSON.stringify(credentialPreferenceIdentitySchema.parse(input)),
        },
      ),
  }
}

function recordConfigAccessClient(options: RecordClientOptions) {
  return {
    configAccess: () => request(options, '/v1/config-access', configAccessListSchema),
    grantConfigAccess: (email: string, spaceId: string) =>
      request(options, '/v1/config-access/grant', configAccessGrantSchema, {
        method: 'POST',
        headers: recordWriteDestinationHeaders(spaceId),
        body: JSON.stringify({ email }),
      }),
    setMemberPermission: (
      email: string,
      permission: z.infer<typeof memberPermission>,
      spaceId: string,
    ) =>
      request(options, '/v1/members/permission', memberPermissionSchema, {
        method: 'POST',
        headers: recordWriteDestinationHeaders(spaceId),
        body: JSON.stringify({ email, permission }),
      }),
    withdrawConfigAccess: (email: string, spaceId: string) =>
      request(options, '/v1/config-access/withdraw', configAccessWithdrawSchema, {
        method: 'POST',
        headers: recordWriteDestinationHeaders(spaceId),
        body: JSON.stringify({ email }),
      }),
  }
}

function recordPublicDocsClient(options: RecordClientOptions) {
  return {
    publicDocs: () => publicRequest(options, '/public/v1/docs', publicDocsSchema),
    publicDoc: (id: string) =>
      publicRequest(options, `/public/v1/docs/${encodeURIComponent(id)}`, publicDocSchema),
    publicDocSearch: (search: string) =>
      publicRequest(options, query('/public/v1/docs/search', { q: search }), hostedDocSearchSchema),
  }
}

/** Addresses one request to a space the caller belongs to instead of the active space. */
function spaceDestination(spaceId?: string): RequestInit | undefined {
  return spaceId ? { headers: recordRequestHeaders({ destinationSpaceId: spaceId }) } : undefined
}

function recordDocReadClient(options: RecordClientOptions) {
  return {
    docs: (input: RecordDocListInput = {}, spaceId?: string) =>
      request(
        options,
        query('/v1/docs', {
          scope: input.scope,
          subject: input.subject,
          slug: input.slug,
          owner: input.owner === null ? '' : input.owner,
          audience: input.audience,
          status: input.status,
          kind: input.kind,
          limit: input.limit,
          cursor: input.cursor,
          acrossReadableSpaces: input.acrossReadableSpaces ? 'true' : undefined,
        }),
        docsSchema,
        spaceDestination(spaceId),
      ).then((page) => {
        for (const row of page.unreadable)
          console.warn(`unreadable hosted document ${row.id}: ${row.reason}`)
        return page
      }),
    doc: (id: string, audience?: DocAudience, spaceId?: string) =>
      request(options, query(`/v1/docs/${encodeURIComponent(id)}`, { audience }), docSchema, {
        headers: spaceDestination(spaceId)?.headers,
      }),
    docRevisions: (id: string, audience?: DocAudience, spaceId?: string) =>
      request(
        options,
        query(`/v1/docs/${encodeURIComponent(id)}/revisions`, { audience }),
        docRevisionsSchema,
        spaceDestination(spaceId),
      ),
  }
}

export function createRecordClient(options: RecordClientOptions) {
  return {
    ...recordPublicDocsClient(options),
    ...recordDocReadClient(options),
    whoami: () => request(options, '/v1/whoami', whoamiSchema),
    setActiveSpace: (spaceId: string) =>
      request(options, '/v1/active-space', z.object({ activeSpaceId: z.string() }), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ spaceId }),
      }),
    runsView: (input: RecordRunWindowInput) =>
      request(
        options,
        query('/v1/runs/window', {
          hours: input.hours,
          limit: input.limit,
          offset: input.offset,
          project: input.project,
          agent: input.agent,
          search: input.search,
        }),
        runWindowSchema,
      ),
    run: (id: string) => request(options, `/v1/runs/${id}`, recordRunDetailSchema),
    score: (id: string, input: z.input<typeof scoreInputSchema>, spaceId: string) =>
      request(options, `/v1/runs/${id}/score`, verdictResponseSchema, {
        method: 'PUT',
        headers: recordWriteDestinationHeaders(spaceId),
        body: JSON.stringify(scoreInputSchema.parse(input)),
      }),
    void: (id: string, input: z.input<typeof voidInputSchema>, spaceId: string) =>
      request(options, `/v1/runs/${id}/void`, verdictResponseSchema, {
        method: 'POST',
        headers: recordWriteDestinationHeaders(spaceId),
        body: JSON.stringify(voidInputSchema.parse(input)),
      }),
    contextItems: (holder: string, spaceId: string) =>
      request(options, query(RECORD_CONTEXT_ITEMS_ROUTE, { holder }), contextItemsSchema, {
        headers: recordRequestHeaders({ destinationSpaceId: spaceId }),
      }),
    reviews: (input: RecordReviewListInput = {}) =>
      request(
        options,
        query('/v1/reviews', { limit: input.limit, before: input.cursor }),
        reviewListSchema,
      ),
    review: (id: string) => request(options, `/v1/reviews/${id}`, reviewDetailSchema),
    releases: (input: RecordReleaseListInput) =>
      request(
        options,
        query('/v1/releases', {
          projectId: input.projectId,
          limit: input.limit,
          before: input.cursor,
        }),
        releaseListSchema,
      ),
    latestReleases: (projectId: string) =>
      request(options, query('/v1/releases/latest', { projectId }), latestReleaseListSchema),
    snapshots: () => request(options, '/v1/snapshots', snapshotsSchema),
    ...recordBoardClient(options, request),
    docSearch: (input: RecordDocSearchInput) => recordDocSearch(options, input),
    subjects: (input: { project: string; includeRetired?: boolean }, destinationSpaceId: string) =>
      recordSubjects(options, input, destinationSpaceId),
    putDoc: (input: RecordPutDocInput, destinationSpaceId: string) =>
      putRecordDoc(options, input, destinationSpaceId),
    reorderDocs: (input: RecordDocOrderInput, destinationSpaceId: string) =>
      reorderRecordDocs(options, input, destinationSpaceId),
    deleteDoc: (
      id: string,
      input: { reason: string; author: string; expectedRevision?: string },
      destinationSpaceId: string,
    ) =>
      request(options, `/v1/docs/${encodeURIComponent(id)}`, deletedResultSchema, {
        method: 'DELETE',
        headers: recordRequestHeaders({
          destinationSpaceId,
          headers: { 'content-type': 'application/json' },
        }),
        body: JSON.stringify(input),
      }),
    ...recordConfigClient(options),
    ...recordSettingsClient(options),
    ...recordConfigAccessClient(options),
  }
}

export type RecordClient = ReturnType<typeof createRecordClient>
