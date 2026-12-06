// concern: record-api-client
/** HTTP client for the record API. Must not know SQL or local table shape. */

import { hostedApiFetch as apiFetch } from '../../../shared/bounded-fetch.ts'
import type {
  DocAudience,
  DocAudiences,
  DocForm,
  DocKind,
  DocStatus,
} from '../../../shared/docs.ts'
import { hostedJsonFailureMessage, jsonBody } from '../../../shared/http-json.ts'
import { resolveRecordApiUrl } from '../../../shared/record-api-url.ts'
import { hostedRequestSafety, RECORD_SIGN_IN_REMEDY } from '../../../shared/record-remedies.ts'
import { recordRequestHeaders } from '../../../shared/record-request-headers.ts'
import { RECORD_SNAPSHOTS_PAGE_LIMIT } from '../../../shared/record-paging-contract.ts'
import type { TableStorageMeasurement } from '../../../shared/storage-lifecycle.ts'
import type { CanonFinding } from '../canon/canon-lint.ts'
import type { DocGenerator } from '../doc/doc-generator.ts'
import type { DocDelivery, DocRevisionOp } from '../doc/doc-write-allowed.ts'
import { recordBoardClient } from './record-api-client-board.ts'
import {
  type RecordBoardClaimClient,
  recordBoardClaimClient,
} from './record-api-client-board-claims.ts'
import { openBoardStream } from './record-api-client-board-stream.ts'
import { type RecordChangesClient, recordChangesClient } from './record-api-client-changes.ts'
import { recordConfigAccessClient } from './record-api-client-config-access.ts'
import {
  type RecordContextItemClient,
  recordContextItemClient,
} from './record-api-client-context-items.ts'
import { type RecordCountsClient, recordCountsClient } from './record-api-client-counts.ts'
import {
  recordApiUnreachable as classifyRecordApiUnreachable,
  recordApiError,
  recordAuthRefusal,
  recordAuthToken,
} from './record-api-client-error.ts'
import { hostedErrorBody } from './record-api-client-hosted-response.ts'
import { type RecordLensClient, recordLensClient } from './record-api-client-lens.ts'
import { type RecordMachineClient, recordMachineClient } from './record-api-client-machine.ts'
import { recordModerationClient } from './record-api-client-moderation.ts'
import { recordOutsideClient } from './record-api-client-outside.ts'
import {
  docSearchParams,
  type ProjectIdentityClient,
  projectIdentityClient,
  type RecordApiAuthentication,
  type RecordBoardStreamOpen,
  type RecordBoardWatchMethod,
  type RecordClientRequest,
  type RecordDocOrderInput,
  type RecordDocReadMethod,
  type RecordDocWriteMethod,
  type RecordIdentityAndSpaceMethod,
  type RecordProjectSubjectMethod,
  type RecordRequestDestination,
  type RecordSnapshotAndPublicDocMethod,
  type RecordWriteDestination,
  subjectMutationBody,
} from './record-api-client-paths.ts'
import { type RecordPortClient, recordPortClient } from './record-api-client-port.ts'
import { RecordApiRequestError, responseRecord } from './record-api-client-response.ts'
import {
  type RecordSpaceAgentClient,
  recordSpaceAgentClient,
} from './record-api-client-space-agents.ts'
import type { RecordDocRevision } from './record-doc-mapping.ts'

export { recordAuthRefusal, recordAuthToken } from './record-api-client-error.ts'
export { RecordApiRequestError } from './record-api-client-response.ts'

import {
  markRecordIdentityChanged,
  sendWithStoredRecordSessionToken,
} from '../../../shared/record-session.ts'
import {
  type RecordRoutingEvidenceClient,
  recordRoutingEvidenceClient,
} from './record-api-client-routing-evidence.ts'
import {
  recordIdentityResponse as parseRecordIdentityResponse,
  type RecordSessionClient,
  recordSessionClient,
} from './record-api-client-session.ts'
import type { RecordSettingsClient } from './record-api-client-settings.ts'
import { recordTransport } from './record-api-client-transport.ts'
import { type RecordWorkflowClient, recordWorkflowClient } from './record-api-client-workflow.ts'
import type {
  HostedBoardAcceptInput,
  HostedBoardChanges,
  HostedBoardFilingCompleteInput,
  HostedBoardFilingFailInput,
  HostedBoardMessage,
  HostedBoardOverview,
  HostedBoardOverviewFilters,
  HostedBoardReceipt,
  HostedBoardReceiptInput,
  HostedBoardSessionInput,
  HostedBoardStatus,
  HostedBoardSuccessorInput,
  HostedBoardSuccessorResult,
  HostedBoardThread,
} from './record-board-contract.ts'
import {
  type RecordDocWriteResponse,
  recordDocWriteResponseFields,
} from './record-doc-transport-contract.ts'
import { selectRecordApiTransport as selectTransport } from './record-identity-memo.ts'
import type { HostedRecordInvitation } from './record-pending-invitations.ts'
import type {
  PublicRecordDoc,
  PublicRecordDocTreeItem,
  RecordDocSearchMatch,
} from './record-public-docs.ts'
import { storedRecordToken, storedRecordTokenAsync } from './record-session.ts'
import type { SnapshotKind } from './record-snapshots.ts'
import type { RecordSubject } from './record-subjects.ts'
import { spaceDeleteTransport, trialSpaceDeleteTransport } from './record-trial-space-contract.ts'
import { currentRecordWriteDecision } from './record-write-authority.ts'

export type RecordDocUpsertInput = {
  scope: string
  subject: string | null
  owner?: string | null
  slug: string
  title: string
  body: string
  bodyTrimmed?: boolean
  delivery: DocDelivery
  audiences: DocAudiences
  parentRecordId?: string | null
  position: number
  featured?: boolean
  status?: DocStatus
  kind?: DocKind
  form?: DocForm | null
  articleSubjectId?: string | null
  relatedSubjectIds?: string[]
  sourceFiles?: string[]
  checkedAgainstCommit?: string | null
  summary?: string | null
  replacementSlug?: string | null
  projectName?: string | null
  projectId?: string | null
  reason: string
  author: string
  sessionId?: string | null
  forceInject?: string
  op?: DocRevisionOp
  at?: string
  id?: string
  revisionId?: string
  expectedRevision?: string
  generator?: DocGenerator
}
type CreateOrganizationInput = { name: string; slug: string; metadata?: Record<string, unknown> }
type RecordDocImportResult = RecordDocWriteResponse<{ id: string; revisionIds: string[] }>
type RecordDocWriteContext = Pick<
  RecordDocUpsertInput,
  'reason' | 'author' | 'sessionId' | 'expectedRevision'
>

export type RecordDocImportInput = {
  expectedRevision?: string
  doc: {
    id?: string
    scope: string
    subject: string | null
    owner?: string | null
    slug: string
    title: string
    body: string
    bodyTrimmed?: boolean
    delivery: DocDelivery
    audiences?: DocAudiences
    parentId?: string | null
    position?: number
    featured?: boolean
    status?: DocStatus
    kind?: DocKind
    form?: DocForm | null
    articleSubjectId?: string | null
    relatedSubjectIds?: string[]
    sourceFiles?: string[]
    checkedAgainstCommit?: string | null
    summary?: string | null
    replacementSlug?: string | null
    projectName?: string | null
    projectId?: string | null
    createdAt: string
    updatedAt: string
    deletedAt: string | null
  }
  revisions: Array<{
    id: string
    scope: string
    subject: string | null
    owner?: string | null
    slug: string
    op: DocRevisionOp
    title: string
    body: string
    delivery: DocDelivery
    audiences?: DocAudiences
    parentId?: string | null
    position?: number
    featured?: boolean
    status?: DocStatus
    kind?: DocKind
    form?: DocForm | null
    articleSubjectId?: string | null
    relatedSubjectIds?: string[]
    sourceFiles?: string[]
    checkedAgainstCommit?: string | null
    summary?: string | null
    replacementSlug?: string | null
    author: string
    reason: string
    sessionId?: string | null
    at: string
  }>
}

export type RecordCanonImportInput = {
  address: { kind: 'user' } | { kind: 'project'; subject: string; projectId: string }
  rows: Array<{ slug: string; title: string; body: string }>
  expectedRevisions: Record<string, string>
  reason: string
  author: string
}

export type RecordCanonImportResult = {
  rows: Array<{ slug: string; id: string; revisionId: string }>
  deletions: Array<{ slug: string; id: string; revisionId: string }>
  findings: CanonFinding[]
  bootstrap: boolean
}

export type {
  RecordApiAuthentication,
  RecordBoardStreamOpen,
  RecordRequestDestination,
  RecordWriteDestination,
} from './record-api-client-paths.ts'

export type RecordApiClient = ProjectIdentityClient &
  RecordChangesClient &
  RecordLensClient &
  RecordMachineClient &
  RecordSessionClient &
  RecordPortClient &
  RecordWorkflowClient &
  RecordSettingsClient &
  RecordCountsClient &
  ReturnType<typeof recordModerationClient> &
  ReturnType<typeof recordOutsideClient> &
  ReturnType<typeof recordConfigAccessClient> &
  RecordContextItemClient &
  RecordSpaceAgentClient &
  RecordBoardClaimClient & {
    storage(): Promise<{ tables: TableStorageMeasurement[] }>
    listRoutingEvidence: RecordRoutingEvidenceClient['listRoutingEvidence']
    createOrganization(input: CreateOrganizationInput): Promise<{ id: string; slug: string }>
    deleteTrialSpace(slug: string): Promise<ReturnType<typeof trialSpaceDeleteTransport.response>>
    deleteSpace(
      slug: string,
      confirmation: string,
    ): Promise<ReturnType<typeof spaceDeleteTransport.response>>
    setActiveOrganization(input: {
      organizationId?: string
      organizationSlug?: string
    }): Promise<{ id: string; slug: string }>
    listInvitations(): Promise<HostedRecordInvitation[]>
    acceptInvitation(invitationId: string): Promise<{ invitation: { organizationId: string } }>
    inviteMember(input: {
      email: string
      role: 'member' | 'admin' | 'owner'
      organizationId: string
    }): Promise<{ id: string }>
    removeMember(input: { email: string; organizationId: string }): Promise<void>
    putSnapshot(
      kind: SnapshotKind,
      input: { machineId: string; payload: unknown },
      destination: RecordWriteDestination,
    ): Promise<{ takenAt: string }>
    listSnapshots(): Promise<{
      items: Array<{
        id: string
        kind: SnapshotKind
        machineId: string
        payload: unknown
        takenAt: string
      }>
    }>
    listPublicDocs(): Promise<{ items: PublicRecordDocTreeItem[] }>
    getPublicDoc(id: string): Promise<PublicRecordDoc>
    searchPublicDocs(query: string): Promise<{ items: RecordDocSearchMatch[] }>
    searchDocs(query: {
      q: string
      scope?: string
      subject?: string | null
      audience?: DocAudience
      acrossReadableSpaces?: boolean
    }): Promise<{ items: RecordDocSearchMatch[] }>
    listDocs(
      query: {
        scope?: string
        subject?: string | null
        slug?: string
        owner?: string | null
        audience?: DocAudience
        status?: DocStatus
        delivery?: DocDelivery
        updatedSince?: string
        limit?: number
        cursor?: string | null
        includeDeleted?: boolean
        kind?: DocKind
        acrossReadableSpaces?: boolean
        frontmatterOnly?: string[]
      },
      destination?: RecordRequestDestination,
    ): Promise<{
      items: Record<string, unknown>[]
      unreadable?: Array<{ id: string; reason: string }>
      nextCursor: string | null
      endCursor?: string | null
    }>
    getDoc(id: string, destination?: RecordRequestDestination): Promise<Record<string, unknown>>
    getDocRevision(id: string, destination?: RecordRequestDestination): Promise<RecordDocRevision>
    listRevisions(
      id: string,
      destination?: RecordRequestDestination,
    ): Promise<Record<string, unknown>[]>
    upsertDoc(
      input: RecordDocUpsertInput,
      destination: RecordWriteDestination,
    ): Promise<RecordDocWriteResponse<{ id: string; revisionId: string }>>
    reorderDocs(
      input: RecordDocOrderInput,
      destination: RecordWriteDestination,
    ): Promise<{ orderedIds: string[] }>
    importDoc(
      input: RecordDocImportInput,
      destination: RecordWriteDestination,
    ): Promise<RecordDocImportResult>
    importCanon(
      input: RecordCanonImportInput,
      destination: RecordWriteDestination,
    ): Promise<RecordCanonImportResult>
    deleteDoc(
      id: string,
      input: RecordDocWriteContext & { generator?: DocGenerator },
      destination: RecordWriteDestination,
    ): Promise<{ id: string; revisionId: string }>
    consumeDoc(
      id: string,
      input: RecordDocWriteContext,
      destination: RecordWriteDestination,
    ): Promise<{ id: string; revisionId: string; alreadyConsumed: boolean }>
    restoreDoc(
      id: string,
      input: RecordDocWriteContext & { revisionId: string },
      destination: RecordWriteDestination,
    ): Promise<{ id: string; revisionId: string }>
    renameSubject(
      input: {
        from: string
        to: string
        count: number
      },
      destination: RecordWriteDestination,
    ): Promise<{ docs: number; revisions: number }>
    listProjectSubjects(
      query: {
        project?: string
        projectId?: string | null
        includeRetired?: boolean
        order?: 'catalog' | 'updated'
        cursor?: string
        limit?: number
      },
      destination?: RecordRequestDestination,
    ): Promise<{ items: RecordSubject[]; nextCursor: string | null; endCursor?: string | null }>
    addProjectSubject(
      input: {
        id: string
        project: string
        projectId?: string | null
        name: string
        definition: string
      },
      destination: RecordWriteDestination,
    ): Promise<RecordSubject>
    renameProjectSubject(
      input: { project: string; projectId?: string | null; id: string; name: string },
      destination: RecordWriteDestination,
    ): Promise<RecordSubject>
    defineProjectSubject(
      input: { project: string; projectId?: string | null; id: string; definition: string },
      destination: RecordWriteDestination,
    ): Promise<RecordSubject>
    reorderProjectSubjects(
      input: { project: string; projectId?: string | null; ids: string[] },
      destination: RecordWriteDestination,
    ): Promise<{ items: RecordSubject[] }>
    retireProjectSubject(
      input: { project: string; projectId?: string | null; id: string },
      destination: RecordWriteDestination,
    ): Promise<RecordSubject>
    listScores(query: {
      updatedSince?: string
      limit?: number
      cursor?: string | null
    }): Promise<{ items: Record<string, unknown>[]; nextCursor: string | null }>
    listBoardMessages(
      query?: HostedBoardOverviewFilters,
      signal?: AbortSignal,
    ): Promise<HostedBoardOverview>
    postBoardMessage: ReturnType<typeof recordBoardClient>['postBoardMessage']
    replyBoardMessage: ReturnType<typeof recordBoardClient>['replyBoardMessage']
    withdrawBoardMessage(
      id: string,
      destination: RecordWriteDestination,
      input?: HostedBoardSessionInput,
      signal?: AbortSignal,
    ): Promise<HostedBoardMessage>
    acceptBoardAnswer(
      id: string,
      input: HostedBoardAcceptInput,
      destination: RecordWriteDestination,
    ): Promise<HostedBoardThread>
    takeBoardFilingLease(
      id: string,
      destination: RecordWriteDestination,
      input?: HostedBoardSessionInput,
    ): Promise<HostedBoardMessage>
    completeBoardFilingLease(
      id: string,
      input: HostedBoardFilingCompleteInput,
      destination: RecordWriteDestination,
    ): Promise<HostedBoardMessage>
    failBoardFilingLease(
      id: string,
      input: HostedBoardFilingFailInput,
      destination: RecordWriteDestination,
    ): Promise<HostedBoardMessage>
    getBoardThread(id: string): Promise<HostedBoardThread>
    getBoardStatus(id: string): Promise<HostedBoardStatus>
    putBoardReceipt(
      input: HostedBoardReceiptInput,
      destination: RecordWriteDestination,
      signal?: AbortSignal,
    ): Promise<HostedBoardReceipt>
    listBoardChanges(
      query: {
        after?: string
        limit?: number
        machineId?: string | null
        presence?: import('./record-board-contract.ts').HostedBoardPresenceInput[]
        signal?: AbortSignal
      },
      destination?: RecordRequestDestination,
    ): Promise<HostedBoardChanges>
    takeBoardSuccessor(
      input: HostedBoardSuccessorInput,
      destination: RecordWriteDestination,
    ): Promise<HostedBoardSuccessorResult>
    openBoardStream(signal?: AbortSignal): Promise<RecordBoardStreamOpen>
  }

const INJECT_KEY = Symbol.for('orch.record-api-client')
type InjectSlot = { current: RecordApiClient | null }

function injectSlot(): InjectSlot {
  const holder = globalThis as typeof globalThis & { [INJECT_KEY]?: InjectSlot }
  const existing = holder[INJECT_KEY]
  if (existing) return existing
  const created = { current: null }
  holder[INJECT_KEY] = created
  return created
}

export const recordApiClientInjected = (): boolean => injectSlot().current !== null

const recordApiUnreachable = (
  error: unknown,
  outcome: Parameters<typeof classifyRecordApiUnreachable>[2],
  origin = recordApiBaseUrl(),
) => classifyRecordApiUnreachable(error, origin, outcome)

export const recordIdentityResponse = (body: unknown) =>
  parseRecordIdentityResponse(body, (message) => recordApiUnreachable(new Error(message), 'probe'))

async function recordEmailAuthRequest(
  path: '/api/auth/sign-in/email' | '/api/auth/sign-up/email',
  body: Record<string, string>,
) {
  const origin = recordApiBaseUrl()
  let response: Response
  try {
    response = await recordTransport(origin, path, {
      method: 'POST',
      headers: new Headers({ 'content-type': 'application/json' }),
      body: JSON.stringify(body),
    })
  } catch (error) {
    throw classifyRecordApiUnreachable(error, origin, 'non-idempotent')
  }
  const result = await jsonBody(response, `${origin}${path}`)
  const payload = result.ok ? result.value : null
  if (!response.ok)
    throw recordAuthRefusal(
      response.status,
      hostedErrorBody(result, `${origin}${path}`, response.status),
      response.headers,
    )
  if (!result.ok) throw new Error(hostedJsonFailureMessage(result))
  const token = recordAuthToken(response.headers, payload)
  const user = responseRecord(payload).user
  if (!token || !user || typeof user !== 'object') throw new Error(RECORD_SIGN_IN_REMEDY)
  return { token, user: user as Record<string, unknown> }
}

export type RecordSessionResult = { token: string; user: Record<string, unknown> }

export const recordApiSignIn = (email: string, password: string): Promise<RecordSessionResult> =>
  recordEmailAuthRequest('/api/auth/sign-in/email', { email, password })

export const recordApiSignUp = (
  email: string,
  name: string,
  password: string,
): Promise<RecordSessionResult> =>
  recordEmailAuthRequest('/api/auth/sign-up/email', { email, name, password })

export function recordApiBaseUrl(
  environment: Record<string, string | undefined> = process.env,
): string {
  const url = resolveRecordApiUrl(environment)
  if (
    environment.NODE_ENV === 'test' &&
    !environment.BOTTEGA_TEST_POSTGRES_CONTAINER &&
    !injectSlot().current
  )
    throw new Error('record API client refuses a real base URL unless a stub is injected in tests')
  return url.replace(/\/$/, '')
}

export async function recordApiRequest<T>(
  path: string,
  init: RequestInit & {
    schema?: (body: unknown) => T
    acceptedError?: { status: number; schema: (body: unknown) => T }
    destinationSpaceId?: string
  } = {},
  authentication?: RecordApiAuthentication,
  transport: typeof fetch = apiFetch,
  preflight?: () => void,
  origin?: string,
  database?: Parameters<typeof storedRecordToken>[0],
): Promise<T> {
  preflight ? preflight() : throwIfRecordApiRequestRefused(database)
  const resolvedOrigin = origin ?? recordApiBaseUrl()
  const readToken = async () =>
    init.signal
      ? await (authentication
          ? authentication.tokenAsync(init.signal)
          : storedRecordTokenAsync(database, init.signal))
      : authentication
        ? authentication.token()
        : storedRecordToken(database)
  const send = async (bearer: string) => {
    const { destinationSpaceId: s, headers: h } = init
    const headers = recordRequestHeaders({ bearerToken: bearer, destinationSpaceId: s, headers: h })
    if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
    try {
      return await recordTransport(resolvedOrigin, path, { ...init, headers }, transport)
    } catch (error) {
      throw classifyRecordApiUnreachable(error, resolvedOrigin, hostedRequestSafety(init.method))
    }
  }
  const sendStored = async (token: string | null) => {
    if (!token) throw new RecordApiRequestError(RECORD_SIGN_IN_REMEDY, 'refused')
    return send(token)
  }
  const response = authentication
    ? await sendStored(await readToken())
    : await sendWithStoredRecordSessionToken(sendStored, {
        signal: init.signal ?? undefined,
        readToken,
      })
  const result = await jsonBody(response, `${resolvedOrigin}${path}`)
  const body = result.ok ? result.value : null
  if (!response.ok) {
    if (init.acceptedError?.status === response.status) return init.acceptedError.schema(body)
    throw recordApiError(
      hostedErrorBody(result, `${resolvedOrigin}${path}`, response.status),
      response.status,
      response.headers,
    )
  }
  if (!result.ok)
    throw classifyRecordApiUnreachable(
      new Error(hostedJsonFailureMessage(result)),
      resolvedOrigin,
      hostedRequestSafety(init.method),
    )
  return (init.schema ? init.schema(body) : (body as T)) as T
}

function throwIfRecordApiRequestRefused(database?: Parameters<typeof storedRecordToken>[0]): void {
  const authority = currentRecordWriteDecision(database)
  if (authority.verdict === 'refused') throw new RecordApiRequestError(authority.refusal, 'refused')
}

async function publicRequest<T>(
  path: string,
  transport: typeof fetch = apiFetch,
  origin: () => string = recordApiBaseUrl,
): Promise<T> {
  let response: Response
  try {
    response = await recordTransport(
      origin(),
      path,
      {
        method: 'GET',
        credentials: 'omit',
        headers: new Headers(),
      },
      transport,
    )
  } catch (error) {
    throw recordApiUnreachable(error, 'probe')
  }
  const resolvedOrigin = origin()
  const result = await jsonBody(response, `${resolvedOrigin}${path}`)
  const body = result.ok ? result.value : null
  if (!response.ok)
    throw recordApiError(
      hostedErrorBody(result, `${resolvedOrigin}${path}`, response.status),
      response.status,
    )
  if (!result.ok)
    throw classifyRecordApiUnreachable(
      new Error(hostedJsonFailureMessage(result)),
      resolvedOrigin,
      'probe',
    )
  return body as T
}

function ids(body: unknown): RecordDocWriteResponse<{ id: string; revisionId: string }> {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  if (typeof record.id !== 'string' || typeof record.revisionId !== 'string') {
    throw recordApiUnreachable(new Error('record API returned an invalid body'), 'non-idempotent')
  }
  return {
    id: record.id,
    revisionId: record.revisionId,
    ...recordDocWriteResponseFields(record),
  }
}

function importIds(body: unknown): RecordDocImportResult {
  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  if (
    typeof record.id !== 'string' ||
    !Array.isArray(record.revisionIds) ||
    record.revisionIds.some((value) => typeof value !== 'string')
  ) {
    throw recordApiUnreachable(new Error('record API returned an invalid body'), 'non-idempotent')
  }
  return {
    id: record.id,
    revisionIds: record.revisionIds as string[],
    ...recordDocWriteResponseFields(record),
  }
}

function organizationResponse(body: unknown): { id: string; slug: string } {
  const value = responseRecord(body)
  if (typeof value.id !== 'string' || typeof value.slug !== 'string')
    throw recordApiUnreachable(
      new Error('record API returned an invalid organization'),
      'non-idempotent',
    )
  return { id: value.id, slug: value.slug }
}

export function recordInvitationListResponse(body: unknown): HostedRecordInvitation[] {
  if (!Array.isArray(body))
    throw recordApiUnreachable(new Error('record API returned an invalid invitation list'), 'probe')
  return body.map((row) => {
    const value = responseRecord(row)
    for (const field of [
      'id',
      'spaceName',
      'spaceSlug',
      'role',
      'inviterEmail',
      'expiresAt',
    ] as const) {
      if (typeof value[field] !== 'string')
        throw recordApiUnreachable(
          new Error('record API returned an invalid invitation list'),
          'probe',
        )
    }
    const expiresAt = new Date(value.expiresAt as string)
    if (Number.isNaN(expiresAt.getTime()))
      throw recordApiUnreachable(new Error('record API returned an invalid invitation'), 'probe')
    return value as HostedRecordInvitation
  })
}

function acceptedInvitationResponse(
  body: unknown,
): Awaited<ReturnType<RecordApiClient['acceptInvitation']>> {
  const value = responseRecord(body)
  const invitation = responseRecord(value.invitation)
  if (typeof invitation.organizationId !== 'string')
    throw recordApiUnreachable(
      new Error('record API returned an invalid accepted invitation'),
      'non-idempotent',
    )
  return { invitation: { organizationId: invitation.organizationId } }
}

async function listDocRevisionsRequest(
  id: string,
  destination?: RecordRequestDestination,
  request: RecordClientRequest = recordApiRequest,
): Promise<Record<string, unknown>[]> {
  const body = await request<{ items?: Record<string, unknown>[] }>(
    `/v1/docs/${id}/revisions`,
    destination,
  )
  return Array.isArray(body) ? body : (body.items ?? [])
}

export function authenticatedRecordApiClient(
  authentication: RecordApiAuthentication,
  transport?: typeof fetch,
): RecordApiClient {
  return recordApiClient(
    (path, init) => recordApiRequest(path, init, authentication, transport ?? apiFetch),
    transport,
  )
}

export function recordApiClient(
  request = recordApiRequest,
  transport?: typeof fetch,
  database?: Parameters<typeof storedRecordToken>[0],
): RecordApiClient {
  const injected = injectSlot().current
  if (injected) return injected
  if (process.env.NODE_ENV === 'test' && !process.env.BOTTEGA_TEST_POSTGRES_CONTAINER)
    throw new Error('record API client refuses a real base URL unless a stub is injected in tests')
  return recordApiClientOver(
    selectTransport(request, recordApiRequest, recordApiBaseUrl, transport ?? apiFetch, database),
    { transport: transport ?? apiFetch, streamTransport: transport },
  )
}

type RecordApiClientSeams = {
  transport?: typeof fetch
  origin?: () => string
  streamToken?: () => string | null
  streamTransport?: typeof fetch
  preflight?: () => void
}

export function recordApiClientOver(
  request: RecordClientRequest,
  seams: RecordApiClientSeams = {},
): RecordApiClient {
  const transport = seams.transport ?? apiFetch
  const origin = seams.origin ?? recordApiBaseUrl
  const client: RecordApiClient = {
    storage: () => request<{ tables: TableStorageMeasurement[] }>('/v1/storage'),
    ...recordChangesClient(request),
    ...recordMachineClient(request),
    ...recordConfigAccessClient(request),
    ...recordModerationClient(request),
    ...recordOutsideClient(request),
    ...recordSessionClient(request, recordIdentityResponse),
    ...recordIdentityAndSpaceClient(request),
    ...recordSnapshotAndPublicDocClient(request, transport, origin),
    ...recordDocReadClient(request),
    ...recordDocWriteClient(request),
    ...recordContextItemClient(request),
    ...recordSpaceAgentClient(request),
    ...recordBoardClaimClient(request),
    ...recordLensClient(request),
    ...recordPortClient(request),
    ...recordWorkflowClient(request),
    ...projectIdentityClient(request),
    ...recordProjectSubjectClient(request),
    ...recordRoutingEvidenceClient(request),
    ...recordCountsClient(request),
    listScores: (query) => {
      const search = new URLSearchParams()
      if (query.updatedSince) search.set('updatedSince', query.updatedSince)
      if (query.limit) search.set('limit', String(query.limit))
      if (query.cursor) search.set('cursor', query.cursor)
      const suffix = search.toString()
      return request(`/v1/scores${suffix ? `?${suffix}` : ''}`)
    },
    ...recordBoardClient(request),
    ...recordApiBoardWatchClient(
      seams.streamTransport,
      seams.streamToken ?? storedRecordToken,
      seams.preflight ?? throwIfRecordApiRequestRefused,
      origin,
    ),
  }
  return client
}

const recordSnapshotAndPublicDocClient = (
  request = recordApiRequest,
  transport: typeof fetch = apiFetch,
  origin: () => string = recordApiBaseUrl,
): Pick<RecordApiClient, RecordSnapshotAndPublicDocMethod> => ({
  putSnapshot: (kind, input, destination) =>
    request(`/v1/snapshots/${kind}`, {
      method: 'PUT',
      body: JSON.stringify(input),
      ...destination,
    }),
  listSnapshots: async () => {
    const items: Awaited<ReturnType<RecordApiClient['listSnapshots']>>['items'] = []
    let after: string | null = null
    do {
      const search = new URLSearchParams({ limit: String(RECORD_SNAPSHOTS_PAGE_LIMIT) })
      if (after) search.set('after', after)
      const page = await request<{ items: typeof items; nextCursor: string | null }>(
        `/v1/snapshots?${search.toString()}`,
      )
      items.push(...page.items)
      after = page.nextCursor
    } while (after)
    return { items }
  },
  listPublicDocs: () => publicRequest('/public/v1/docs', transport, origin),
  getPublicDoc: (id) => publicRequest(`/public/v1/docs/${id}`, transport, origin),
  searchPublicDocs: (query) =>
    publicRequest(`/public/v1/docs/search?${new URLSearchParams({ q: query })}`, transport, origin),
})

const recordDocReadClient = (
  request = recordApiRequest,
): Pick<RecordApiClient, RecordDocReadMethod> => ({
  searchDocs: (query) => request(`/v1/docs/search?${docSearchParams(query)}`),
  listDocs: (query, destination) => {
    const search = new URLSearchParams()
    if (query.scope) search.set('scope', query.scope)
    if (query.subject !== undefined) search.set('subject', query.subject ?? '')
    if (query.slug !== undefined) search.set('slug', query.slug)
    if (query.owner !== undefined) search.set('owner', query.owner ?? '')
    if (query.audience) search.set('audience', query.audience)
    if (query.status) search.set('status', query.status)
    if (query.delivery) search.set('delivery', query.delivery)
    if (query.kind) search.set('kind', query.kind)
    if (query.updatedSince) search.set('updatedSince', query.updatedSince)
    if (query.limit) search.set('limit', String(query.limit))
    if (query.cursor) search.set('cursor', query.cursor)
    if (query.includeDeleted) search.set('includeDeleted', 'true')
    if (query.acrossReadableSpaces) search.set('acrossReadableSpaces', 'true')
    for (const prefix of query.frontmatterOnly ?? []) search.append('frontmatterOnly', prefix)
    const suffix = search.toString()
    return request(`/v1/docs${suffix ? `?${suffix}` : ''}`, destination)
  },
  getDoc: (id, destination) => request(`/v1/docs/${id}`, destination),
  getDocRevision: (id, destination) => request(`/v1/doc-revisions/${id}`, destination),
  listRevisions: (id, destination) => listDocRevisionsRequest(id, destination, request),
})

const recordDocWriteClient = (
  request = recordApiRequest,
): Pick<RecordApiClient, RecordDocWriteMethod> => ({
  upsertDoc: (input, destination) =>
    request('/v1/docs', { method: 'PUT', body: JSON.stringify(input), ...destination }).then(ids),
  reorderDocs: (input, destination) =>
    request('/v1/docs/order', {
      method: 'PUT',
      body: JSON.stringify(input),
      ...destination,
    }),
  applySettingsPermission: (input, destination) =>
    request('/v1/settings/permission', {
      method: 'POST',
      body: JSON.stringify(input),
      ...destination,
    }),
  applySettingsAutoMode: (input, destination) =>
    request('/v1/settings/auto-mode', {
      method: 'POST',
      body: JSON.stringify(input),
      ...destination,
    }),
  importDoc: (input, destination) =>
    request('/v1/docs/import', {
      method: 'POST',
      body: JSON.stringify(input),
      ...destination,
    }).then(importIds),
  importCanon: (input, destination) =>
    request('/v1/docs/canon/import', {
      method: 'POST',
      body: JSON.stringify(input),
      ...destination,
    }),
  deleteDoc: (id, input, destination) =>
    request(`/v1/docs/${id}`, {
      method: 'DELETE',
      body: JSON.stringify(input),
      ...destination,
    }).then(ids),
  consumeDoc: async (id, input, destination) => {
    const body = await request<Record<string, unknown>>(`/v1/docs/${id}/consume`, {
      method: 'POST',
      body: JSON.stringify(input),
      ...destination,
    })
    return {
      ...ids(body),
      alreadyConsumed: Boolean(body.alreadyConsumed),
    }
  },
  restoreDoc: (id, input, destination) =>
    request(`/v1/docs/${id}/restore`, {
      method: 'POST',
      body: JSON.stringify(input),
      ...destination,
    }).then(ids),
  renameSubject: (input, destination) =>
    request('/v1/docs/rename-subject', {
      method: 'POST',
      body: JSON.stringify(input),
      ...destination,
    }),
})

const recordProjectSubjectClient = (
  request = recordApiRequest,
): Pick<RecordApiClient, RecordProjectSubjectMethod> => ({
  listProjectSubjects: (query, destination) => {
    const search = new URLSearchParams()
    if (query.project) search.set('project', query.project)
    if (query.projectId) search.set('projectId', query.projectId)
    if (query.includeRetired) search.set('includeRetired', 'true')
    if (query.order) search.set('order', query.order)
    if (query.cursor) search.set('cursor', query.cursor)
    if (query.limit) search.set('limit', String(query.limit))
    return request(`/v1/subjects?${search}`, destination)
  },
  addProjectSubject: (input, destination) =>
    request('/v1/subjects', { method: 'PUT', body: JSON.stringify(input), ...destination }),
  renameProjectSubject: (input, destination) =>
    request(`/v1/subjects/${input.id}/rename`, {
      method: 'POST',
      body: subjectMutationBody(input, { name: input.name }),
      ...destination,
    }),
  defineProjectSubject: (input, destination) =>
    request(`/v1/subjects/${input.id}/define`, {
      method: 'POST',
      body: subjectMutationBody(input, { definition: input.definition }),
      ...destination,
    }),
  reorderProjectSubjects: (input, destination) =>
    request('/v1/subjects/reorder', {
      method: 'POST',
      body: JSON.stringify(input),
      ...destination,
    }),
  retireProjectSubject: (input, destination) =>
    request(`/v1/subjects/${input.id}/retire`, {
      method: 'POST',
      body: JSON.stringify({ project: input.project, projectId: input.projectId }),
      ...destination,
    }),
})

function recordIdentityAndSpaceClient(
  request: RecordClientRequest = recordApiRequest,
): Pick<RecordApiClient, RecordIdentityAndSpaceMethod> {
  const changingRequest: RecordClientRequest = async (path, init) => {
    return request(path, init).finally(markRecordIdentityChanged)
  }
  return {
    createOrganization: (input) =>
      changingRequest('/api/auth/organization/create', {
        method: 'POST',
        body: JSON.stringify(input),
        schema: organizationResponse,
      }),
    setActiveOrganization: (input) =>
      changingRequest('/api/auth/organization/set-active', {
        method: 'POST',
        body: JSON.stringify(input),
        schema: organizationResponse,
      }),
    listInvitations: () =>
      request('/v1/invitations', {
        schema: recordInvitationListResponse,
      }),
    acceptInvitation: (invitationId) =>
      changingRequest('/api/auth/organization/accept-invitation', {
        method: 'POST',
        body: JSON.stringify({ invitationId }),
        schema: acceptedInvitationResponse,
      }),
    inviteMember: (input) =>
      request('/api/auth/organization/invite-member', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    removeMember: ({ email, organizationId }) =>
      changingRequest('/api/auth/organization/remove-member', {
        method: 'POST',
        body: JSON.stringify({ memberIdOrEmail: email, organizationId }),
      }),
    deleteTrialSpace: (slug) =>
      changingRequest('/v1/spaces/delete-trial', trialSpaceDeleteTransport.options(slug)),
    deleteSpace: (slug, confirmation) =>
      changingRequest('/v1/spaces/delete', spaceDeleteTransport.options(slug, confirmation)),
  }
}

function recordApiBoardWatchClient(
  transport?: typeof fetch,
  readToken: () => string | null = storedRecordToken,
  preflight: () => void = throwIfRecordApiRequestRefused,
  origin: () => string = recordApiBaseUrl,
): Pick<RecordApiClient, RecordBoardWatchMethod> {
  const selectedTransport = transport ?? (((url, init) => fetch(url, init)) as typeof fetch)
  return {
    openBoardStream: (signal) =>
      openBoardStream({
        signal,
        transport: selectedTransport,
        readToken,
        preflight,
        origin,
      }),
  }
}
