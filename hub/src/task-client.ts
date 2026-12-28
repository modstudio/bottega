import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { resolveHostedUrl } from '../../shared/hosted-url.ts'
import { jsonBody } from '../../shared/http-json.ts'
import type { RecordSpaceMembership } from '../../shared/record-space-membership.ts'
import type {
  HostedChangeRow,
  HostedRecordChange,
  HostedRecordChangeResult,
} from './hosted-record-change-wire.ts'
import { type HostedRequestSafety, hostedRefusalError } from './hosted-refusal.ts'
import { type HostedSessionMethod, sendHostedSessionRequest } from './hosted-session-send.ts'
import type { HostedTaskPresencePair } from './hosted-task-prune.ts'
import type { HostedComment, HostedDocument, HostedTask } from './hosted-tasks.ts'
import { type HostedTaskLookupRow, TASK_LOOKUP_KEY_LIMIT } from './hosted-tasks.ts'
import { MISSING_HOSTED_URL_REMEDY } from './hosted-write-mode.ts'
import { parseIdentitySetPage } from './identity-set-contract.ts'
import {
  type OperatorWaitingEmailResult,
  operatorWaitingEmailResponseSchema,
} from './operator-waiting-email-contract.ts'
import {
  DAY_IDENTITY_CONFLICT_CODE,
  type HostedPushChange,
  type HostedPushOutcome,
  type PushableHubChangeTable,
} from './push-contract.ts'

const TEST_REFUSAL = `${PLATFORM_SLUG} task client refuses a real hosted URL unless a stub is injected in tests`
const REMEDY = MISSING_HOSTED_URL_REMEDY
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const HOSTED_REQUEST_DEADLINE_MS = 30_000

import type { TaskDocumentVersionPage, TaskDocumentVersionQuery } from './task-document-revision.ts'
export type TaskFetch = (input: string, init?: RequestInit) => Promise<Response>

type HostedRequestOptions = {
  baseUrl?: string
  token?: string | null
  fetch?: TaskFetch
  recordSpace?: string | null
  requestDeadlineMs?: number
}
type HostedWriteRequestOptions = Omit<HostedRequestOptions, 'recordSpace'> & {
  recordSpace: string
}

async function hostedFetch(
  input: string,
  init: RequestInit,
  options: HostedRequestOptions,
): Promise<Response> {
  const controller = new AbortController()
  const deadlineMs = options.requestDeadlineMs ?? HOSTED_REQUEST_DEADLINE_MS
  const timeout = setTimeout(() => controller.abort(), deadlineMs)
  const expired = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => reject(new Error(`request timed out after ${deadlineMs}ms`)),
      { once: true },
    )
  })
  try {
    return await Promise.race([
      (options.fetch ?? fetch)(input, { ...init, signal: controller.signal }),
      expired,
    ])
  } finally {
    clearTimeout(timeout)
  }
}

export type HostedTaskIdentity = {
  userId: string
  userName?: string | null
  activeSpaceId: string
  memberships: RecordSpaceMembership[]
  capabilities?: {
    projectNoteCounters?: boolean
    targetSpaceNotes?: boolean
    noteTriageStaleness?: boolean
    recordChanges?: boolean
    spacePush?: boolean
    spacePushTables?: PushableHubChangeTable[]
    dayDelete?: boolean
    spaceIdentitySet?: boolean
  }
}

const SPACE_IDENTITY_SET_REMEDY = 'deploy the hub server at or after the space identity set change'

export function assertSpaceIdentitySet(identity: HostedTaskIdentity) {
  if (identity.capabilities?.spaceIdentitySet !== true)
    throw new Error(
      `hosted hub does not advertise space identity set support; ${SPACE_IDENTITY_SET_REMEDY}`,
    )
}

const PROJECT_NOTE_COUNTERS_REMEDY =
  'deploy the hub server at or after the per-project note counter change'

export function assertProjectNoteCounters(identity: HostedTaskIdentity) {
  if (identity.capabilities?.projectNoteCounters !== true)
    throw new Error(
      `hosted hub does not advertise per-project note counter support; ${PROJECT_NOTE_COUNTERS_REMEDY}`,
    )
}

const TARGET_SPACE_NOTES_REMEDY = 'deploy the hub server at or after the target-space notes change'

export function assertTargetSpaceNotes(identity: HostedTaskIdentity) {
  if (identity.capabilities?.targetSpaceNotes !== true)
    throw new Error(
      `hosted hub does not advertise target-space note support; ${TARGET_SPACE_NOTES_REMEDY}`,
    )
}

export function assertNoteTriageStaleness(identity: HostedTaskIdentity) {
  if (identity.capabilities?.noteTriageStaleness !== true)
    throw new Error(
      'hosted hub does not advertise note triage staleness support; run `scripts/deploy/hosted api` and retry',
    )
}

function assertHostedTaskWriteConfigured(options: { baseUrl?: string } = {}) {
  const baseUrl = options.baseUrl ?? resolveHostedUrl()
  if (!baseUrl) throw new Error(`hosted hub is not configured. ${REMEDY}`)
  return baseUrl
}

async function responseValue(
  response: Response,
  url: string,
  safety: HostedRequestSafety,
): Promise<{ response: Response; value: Record<string, unknown> }> {
  const bodyResult = await jsonBody(response, url)
  const value = bodyResult.ok ? bodyResult.value : null
  if (!bodyResult.ok || !value || typeof value !== 'object' || Array.isArray(value))
    throw hostedRefusalError({
      status: response.status,
      statusText: response.statusText,
      body: value,
      safety,
    })
  return { response, value: value as Record<string, unknown> }
}

async function readResponseObject(
  path: string,
  options: HostedRequestOptions = {},
  safety: HostedRequestSafety = 'probe',
): Promise<{ response: Response; value: Record<string, unknown> }> {
  const baseUrl = assertHostedTaskWriteConfigured(options)
  if (process.env.NODE_ENV === 'test' && !options.fetch) throw new Error(TEST_REFUSAL)
  const url = `${baseUrl.replace(/\/$/, '')}${path}`
  const common = {
    origin: baseUrl,
    url,
    token: options.token,
    safety,
    fetch: (input: string, init: RequestInit) => hostedFetch(input, init, options),
  }
  const response = await sendHostedSessionRequest({
    ...common,
    method: 'GET',
    recordSpace: options.recordSpace,
  })
  return responseValue(response, url, safety)
}

async function writeResponseObject(
  path: string,
  method: Exclude<HostedSessionMethod, 'GET'>,
  body: unknown,
  options: HostedWriteRequestOptions,
  safety: HostedRequestSafety = 'probe',
): Promise<{ response: Response; value: Record<string, unknown> }> {
  const baseUrl = assertHostedTaskWriteConfigured(options)
  if (process.env.NODE_ENV === 'test' && !options.fetch) throw new Error(TEST_REFUSAL)
  const url = `${baseUrl.replace(/\/$/, '')}${path}`
  const response = await sendHostedSessionRequest({
    origin: baseUrl,
    url,
    method,
    body,
    token: options.token,
    recordSpace: options.recordSpace,
    safety,
    fetch: (input: string, init: RequestInit) => hostedFetch(input, init, options),
  })
  return responseValue(response, url, safety)
}

async function readRequest<T>(path: string, options: HostedRequestOptions = {}): Promise<T> {
  const { response, value } = await readResponseObject(path, options)
  if (!response.ok)
    throw hostedRefusalError({
      status: response.status,
      statusText: response.statusText,
      body: value,
      safety: 'probe',
    })
  return value as T
}

async function writeRequest<T>(
  path: string,
  method: Exclude<HostedSessionMethod, 'GET'>,
  body: unknown,
  options: HostedWriteRequestOptions,
  safety: HostedRequestSafety = 'probe',
): Promise<T> {
  const { response, value } = await writeResponseObject(path, method, body, options, safety)
  if (!response.ok)
    throw hostedRefusalError({
      status: response.status,
      statusText: response.statusText,
      body: value,
      safety,
    })
  return value as T
}

class HostedTaskRequestError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export const isMissingHostedTask = (cause: unknown) =>
  cause instanceof HostedTaskRequestError && cause.status === 404

export async function hostedGetTask(
  taskId: string,
  options?: HostedRequestOptions,
): Promise<{ task: HostedTask; comments: HostedComment[]; documents: HostedDocument[] }> {
  const { response, value } = await readResponseObject(
    `/v1/tasks/${encodeURIComponent(taskId)}`,
    options,
  )
  if (!response.ok)
    throw new HostedTaskRequestError(
      response.status,
      hostedRefusalError({
        status: response.status,
        statusText: response.statusText,
        body: value,
        safety: 'probe',
      }).message,
    )
  return value as { task: HostedTask; comments: HostedComment[]; documents: HostedDocument[] }
}

export const hostedCreateTask = (body: unknown, options: HostedWriteRequestOptions) =>
  writeRequest<HostedTask>('/v1/tasks', 'POST', body, options, 'non-idempotent')
export const hostedCreateOperatorWaitingEmail = (
  body: unknown,
  options: HostedWriteRequestOptions,
) => operatorWaitingEmailRequest(body, options)

async function operatorWaitingEmailRequest(
  body: unknown,
  options: HostedWriteRequestOptions,
): Promise<OperatorWaitingEmailResult> {
  const { response, value } = await writeResponseObject(
    '/v1/operator-waiting-emails',
    'POST',
    body,
    options,
    'idempotent',
  )
  if (!response.ok)
    throw hostedRefusalError({
      status: response.status,
      statusText: response.statusText,
      body: value,
      safety: 'idempotent',
    })
  const parsed = operatorWaitingEmailResponseSchema.safeParse(value)
  if (!parsed.success) throw new Error('hosted hub returned an invalid operator waiting email')
  return parsed.data
}
export const hostedDocumentVersions = (
  documentId: string,
  query: TaskDocumentVersionQuery,
  options?: HostedRequestOptions,
) =>
  readRequest<TaskDocumentVersionPage>(
    `/v1/tasks/documents/${encodeURIComponent(documentId)}/versions?${new URLSearchParams(query)}`,
    options,
  )
export const hostedCreateDocument = (
  key: string,
  body: unknown,
  options: HostedWriteRequestOptions,
) =>
  writeRequest<HostedDocument>(
    `/v1/tasks/${encodeURIComponent(key)}/documents`,
    'POST',
    body,
    options,
    'non-idempotent',
  )
export async function hostedListTasks(
  options?: HostedRequestOptions,
  filters: { project?: string; status?: string; parent?: string } = {},
) {
  type Result = { tasks: HostedTask[] }
  const rows: Result = { tasks: [] }
  let cursor: string | null = null
  for (;;) {
    const query = new URLSearchParams()
    if (cursor) query.set('cursor', cursor)
    if (filters.project) query.set('project', filters.project)
    if (filters.status) query.set('status', filters.status)
    if (filters.parent) query.set('parent', filters.parent.toUpperCase())
    const page = await readRequest<Result & { cursor: string; more: boolean }>(
      `/v1/tasks?${query}`,
      options,
    )
    rows.tasks.push(...page.tasks)
    if (!page.more) return { ...rows, cursor: page.cursor, more: false }
    if (page.cursor === cursor) throw new Error('hosted task list cursor did not advance')
    cursor = page.cursor
  }
}

function documentPage(value: Record<string, unknown>) {
  if (!Array.isArray(value.documents) || typeof value.cursor !== 'string')
    throw new Error('hosted hub returned a malformed task document page')
  return {
    documents: value.documents as HostedDocument[],
    cursor: value.cursor,
    more: value.more === true,
  }
}

/** Every live task document of one space, read page by page. */
export async function hostedListDocuments(
  options: HostedRequestOptions,
  filters: { project?: string } = {},
): Promise<HostedDocument[]> {
  const documents: HostedDocument[] = []
  let cursor: string | null = null
  for (;;) {
    const query = new URLSearchParams()
    if (cursor) query.set('cursor', cursor)
    if (filters.project) query.set('project', filters.project)
    const { response, value } = await readResponseObject(`/v1/tasks/documents?${query}`, options)
    if (!response.ok) {
      const refusal = hostedRefusalError({
        status: response.status,
        statusText: response.statusText,
        body: value,
        safety: 'probe',
      })
      // A server without this route reads `documents` as a task key and answers 404.
      if (response.status === 404)
        throw new Error(
          `hosted task document list is unavailable: ${refusal.message}; ${TASK_LOOKUP_DEPLOY_REMEDY}`,
        )
      throw refusal
    }
    const page = documentPage(value)
    documents.push(...page.documents)
    if (!page.more) return documents
    if (page.cursor === cursor) throw new Error('hosted task document cursor did not advance')
    cursor = page.cursor
  }
}

const TASK_LOOKUP_DEPLOY_REMEDY = 'run `scripts/deploy/hosted api` and retry'

function oldTaskLookupRefusal(error: unknown): Error | null {
  const status =
    error instanceof Error && 'status' in error && typeof error.status === 'number'
      ? error.status
      : undefined
  if (status !== 404 && status !== 405) return null
  const message = error instanceof Error ? error.message : String(error)
  return new Error(`hosted task lookup is unavailable: ${message}; ${TASK_LOOKUP_DEPLOY_REMEDY}`, {
    cause: error,
  })
}

export async function hostedLookupTasks(
  project: string,
  keys: string[],
  options: HostedWriteRequestOptions,
): Promise<HostedTaskLookupRow[]> {
  const tasks = new Map<string, HostedTaskLookupRow>()
  for (let index = 0; index < keys.length; index += TASK_LOOKUP_KEY_LIMIT) {
    const chunk = keys.slice(index, index + TASK_LOOKUP_KEY_LIMIT)
    if (!chunk.length) continue
    try {
      const result = await writeRequest<{ tasks: HostedTaskLookupRow[] }>(
        '/v1/tasks/lookup',
        'POST',
        { project, keys: chunk },
        options,
      )
      for (const task of result.tasks) tasks.set(task.record_id, task)
    } catch (error) {
      const refusal = oldTaskLookupRefusal(error)
      if (refusal) throw refusal
      throw error
    }
  }
  return [...tasks.values()]
}

export const hostedTaskPresence = (
  pairs: HostedTaskPresencePair[],
  options: HostedWriteRequestOptions,
) =>
  writeRequest<{
    present: HostedTaskPresencePair[]
    refused: Array<HostedTaskPresencePair & { reason: 'not-a-member' }>
  }>('/v1/tasks/presence', 'POST', { pairs }, options)

export const hostedDeleteTasks = (
  ids: string[],
  confirmation: number | undefined,
  options: HostedWriteRequestOptions,
) =>
  writeRequest<{
    tasks: number
    comments: number
    documents: number
    statusEvents: number
  }>('/v1/tasks', 'DELETE', { ids, confirmation }, options, 'idempotent')

export async function hostedTaskChanges(cursor: string | null, options?: HostedRequestOptions) {
  const query = new URLSearchParams({ includeDeleted: 'true' })
  if (cursor) query.set('cursor', cursor)
  return readRequest<{
    tasks: HostedTask[]
    comments: HostedComment[]
    documents: HostedDocument[]
    statusEvents: import('./hosted-tasks.ts').HostedStatusEvent[]
    cursor: string
    more?: boolean
  }>(`/v1/tasks?${query}`, options)
}

function malformedChangePage(detail: string) {
  return new Error(`hosted change page is malformed: ${detail}`)
}

export type {
  HostedRecordChange,
  HostedRecordChangePage,
  HostedRecordChangeResult,
} from './hosted-record-change-wire.ts'

function parseRecordChangeEntry(value: unknown, index: number): HostedRecordChange {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw malformedChangePage(`changes[${index}] must be an object`)
  const change = value as Record<string, unknown>
  if (
    typeof change.table !== 'string' ||
    typeof change.id !== 'string' ||
    typeof change.space !== 'string'
  )
    throw malformedChangePage(`changes[${index}] must name table, id, and space`)
  if (change.op === 'delete') {
    if ('row' in change)
      throw malformedChangePage(`changes[${index}] delete must not include a row`)
    return { table: change.table, id: change.id, space: change.space, op: 'delete' }
  }
  if (
    change.op !== 'upsert' ||
    !change.row ||
    typeof change.row !== 'object' ||
    Array.isArray(change.row)
  )
    throw malformedChangePage(`changes[${index}] upsert must include a row`)
  return {
    table: change.table,
    id: change.id,
    space: change.space,
    op: 'upsert',
    row: change.row as HostedChangeRow,
  }
}

export async function hostedRecordChanges(
  after: string | undefined,
  options: HostedRequestOptions & { limit?: number } = {},
): Promise<HostedRecordChangeResult> {
  const query = new URLSearchParams()
  if (after !== undefined) query.set('after', after)
  if (options.limit !== undefined) query.set('limit', String(options.limit))
  const { response, value } = await readResponseObject(`/v1/changes?${query}`, options)
  if (response.status === 410) {
    if (
      value.reset !== true ||
      typeof value.cursor !== 'string' ||
      !Array.isArray(value.tables) ||
      !value.tables.every((table) => typeof table === 'string')
    )
      throw malformedChangePage('reset body is invalid')
    return { reset: { cursor: value.cursor, tables: value.tables } }
  }
  if (!response.ok)
    throw hostedRefusalError({
      status: response.status,
      statusText: response.statusText,
      body: value,
      safety: 'probe',
    })
  if (
    !Array.isArray(value.changes) ||
    typeof value.cursor !== 'string' ||
    typeof value.lag !== 'number' ||
    !Number.isInteger(value.lag) ||
    value.lag < 0 ||
    typeof value.more !== 'boolean'
  )
    throw malformedChangePage('feed body is invalid')
  return {
    changes: value.changes.map(parseRecordChangeEntry),
    cursor: value.cursor,
    lag: value.lag,
    more: value.more,
  }
}

function capabilityFlag(capabilities: unknown, name: string): boolean {
  return (
    typeof capabilities === 'object' &&
    capabilities !== null &&
    (capabilities as Record<string, unknown>)[name] === true
  )
}

export async function hostedIdentitySet(
  table: PushableHubChangeTable,
  options: HostedRequestOptions & { after?: string | null } = {},
): Promise<{ ids: string[]; more: boolean }> {
  const query = new URLSearchParams({ table })
  if (options.after) query.set('after', options.after)
  return parseIdentitySetPage(
    await readRequest<Record<string, unknown>>(`/v1/changes/ids?${query}`, options),
  )
}

function malformedPushOutcome(): never {
  throw new Error('hosted hub returned a malformed push outcome')
}

function validatedDayIdentityConflict(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) malformedPushOutcome()
  const conflict = value as Record<string, unknown>
  if (conflict.code !== DAY_IDENTITY_CONFLICT_CODE) return undefined
  if (
    typeof conflict.day !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(conflict.day) ||
    typeof conflict.incomingId !== 'string' ||
    !UUID.test(conflict.incomingId) ||
    typeof conflict.existingId !== 'string' ||
    !UUID.test(conflict.existingId) ||
    (conflict.machineId !== null &&
      (typeof conflict.machineId !== 'string' || !UUID.test(conflict.machineId)))
  )
    malformedPushOutcome()
  return conflict
}

function validatedPushOutcome(value: unknown): HostedPushOutcome {
  if (!value || typeof value !== 'object' || Array.isArray(value)) malformedPushOutcome()
  const row = value as Record<string, unknown>
  if (
    typeof row.id !== 'string' ||
    (row.status !== 'applied' && row.status !== 'duplicate' && row.status !== 'rejected')
  )
    malformedPushOutcome()
  if (row.status === 'rejected') {
    if (
      typeof row.reason !== 'string' ||
      row.adoptedId !== undefined ||
      row.replacedId !== undefined
    )
      malformedPushOutcome()
    const conflict = validatedDayIdentityConflict(row.conflict)
    if (row.conflict !== undefined && conflict === undefined) {
      const outcome = { ...row }
      delete outcome.conflict
      return outcome as HostedPushOutcome
    }
    return row as HostedPushOutcome
  }
  if (
    row.conflict !== undefined ||
    (row.reason !== undefined && typeof row.reason !== 'string') ||
    (row.adoptedId !== undefined &&
      (typeof row.adoptedId !== 'string' || !UUID.test(row.adoptedId))) ||
    (row.replacedId !== undefined &&
      (typeof row.replacedId !== 'string' || !UUID.test(row.replacedId)))
  )
    malformedPushOutcome()
  return row as HostedPushOutcome
}

export async function hostedPushChanges(
  body: HostedPushChange[],
  options: HostedWriteRequestOptions,
): Promise<HostedPushOutcome[]> {
  const baseUrl = assertHostedTaskWriteConfigured(options)
  if (process.env.NODE_ENV === 'test' && !options.fetch) throw new Error(TEST_REFUSAL)
  const url = `${baseUrl.replace(/\/$/, '')}/v1/changes`
  const response = await sendHostedSessionRequest({
    origin: baseUrl,
    url,
    method: 'POST',
    body,
    token: options.token,
    recordSpace: options.recordSpace,
    safety: 'idempotent',
    fetch: (input, init) => hostedFetch(input, init, options),
  })
  const result = await jsonBody(response, url)
  if (!result.ok || !Array.isArray(result.value))
    throw hostedRefusalError({
      status: response.status,
      statusText: response.statusText,
      body: result.ok ? result.value : undefined,
      safety: 'idempotent',
    })
  if (!response.ok)
    throw hostedRefusalError({
      status: response.status,
      statusText: response.statusText,
      body: result.value,
      safety: 'idempotent',
    })
  const outcomes = result.value.map(validatedPushOutcome)
  const expectedIds = Array.isArray(body)
    ? body.map((value) =>
        value && typeof value === 'object' ? (value as Record<string, unknown>).id : null,
      )
    : []
  const returnedIds = outcomes.map((outcome) => outcome.id)
  if (
    expectedIds.some((id) => typeof id !== 'string') ||
    new Set(returnedIds).size !== returnedIds.length ||
    expectedIds.length !== returnedIds.length ||
    expectedIds.some((id) => !returnedIds.includes(id as string))
  )
    throw new Error('hosted hub returned push outcomes that do not match the requested ids')
  return outcomes
}

type TaskIdentityResult =
  | { unauthorized: true; error: Error }
  | { unauthorized: false; value: Record<string, unknown> }

async function taskIdentityResponse(
  options: HostedRequestOptions = {},
): Promise<{ response: Response; url: string }> {
  const baseUrl = assertHostedTaskWriteConfigured(options)
  if (process.env.NODE_ENV === 'test' && !options.fetch) throw new Error(TEST_REFUSAL)
  const url = `${baseUrl.replace(/\/$/, '')}/v1/tasks/identity`
  const response = await sendHostedSessionRequest({
    origin: baseUrl,
    url,
    method: 'GET',
    token: options.token,
    safety: 'probe',
    fetch: (input, init) => hostedFetch(input, init, options),
  })
  return { response, url }
}

async function taskIdentityResult(options: HostedRequestOptions = {}): Promise<TaskIdentityResult> {
  const { response, url } = await taskIdentityResponse(options)
  const bodyResult = await jsonBody(response, url)
  const value = bodyResult.ok ? bodyResult.value : null
  const body =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  if (response.status === 404 && !(typeof body?.remedy === 'string' && body.remedy.trim())) {
    const error = hostedRefusalError({
      status: response.status,
      statusText: response.statusText,
      body: value,
      safety: 'probe',
    })
    const detail =
      typeof body?.error === 'string' && body.error.trim()
        ? body.error
        : response.statusText.trim() || String(response.status)
    error.message = `hosted hub does not serve the task identity route (404): ${detail}; redeploy the hosted hub from this revision`
    throw error
  }
  if (!bodyResult.ok || !value || typeof value !== 'object' || Array.isArray(value))
    throw hostedRefusalError({
      status: response.status,
      statusText: response.statusText,
      body: value,
      safety: 'probe',
    })
  const object = value as Record<string, unknown>
  if (!response.ok) {
    const error = hostedRefusalError({
      status: response.status,
      statusText: response.statusText,
      body: object,
      safety: 'probe',
    })
    if (response.status === 401) return { unauthorized: true, error }
    throw error
  }
  validateTaskIdentityUser(object)
  return { unauthorized: false, value: object }
}

function validateTaskIdentityUser(object: Record<string, unknown>): void {
  if (typeof object.userId !== 'string')
    throw new Error('hosted hub returned a malformed task identity: userId must be a string')
  if (
    object.userName !== undefined &&
    object.userName !== null &&
    typeof object.userName !== 'string'
  )
    throw new Error(
      'hosted hub returned a malformed task identity: userName must be a string or null',
    )
}

export async function hostedTaskIdentity(
  options?: HostedRequestOptions,
): Promise<HostedTaskIdentity> {
  const result = await taskIdentityResult(options)
  if (result.unauthorized) throw result.error
  const value = result.value
  if (!value.activeSpaceId)
    throw new Error('hosted hub has no active space; switch spaces and retry')
  if (!Array.isArray(value.memberships))
    throw new Error('hosted hub returned a malformed task identity: memberships must be an array')
  return {
    userId: value.userId as string,
    userName: (value.userName as string | null | undefined) ?? null,
    activeSpaceId: value.activeSpaceId as string,
    memberships: value.memberships as RecordSpaceMembership[],
    capabilities: {
      projectNoteCounters: capabilityFlag(value.capabilities, 'projectNoteCounters'),
      targetSpaceNotes: capabilityFlag(value.capabilities, 'targetSpaceNotes'),
      noteTriageStaleness: capabilityFlag(value.capabilities, 'noteTriageStaleness'),
      recordChanges: capabilityFlag(value.capabilities, 'recordChanges'),
      spacePush: capabilityFlag(value.capabilities, 'spacePush'),
      dayDelete: capabilityFlag(value.capabilities, 'dayDelete'),
      spaceIdentitySet: capabilityFlag(value.capabilities, 'spaceIdentitySet'),
      spacePushTables:
        typeof value.capabilities === 'object' &&
        value.capabilities !== null &&
        Array.isArray((value.capabilities as Record<string, unknown>).spacePushTables)
          ? ((value.capabilities as Record<string, unknown>)
              .spacePushTables as PushableHubChangeTable[])
          : undefined,
    },
  }
}

export async function hostedSignedInUserId(options?: HostedRequestOptions): Promise<string | null> {
  const result = await taskIdentityResult(options)
  return result.unauthorized ? null : (result.value.userId as string)
}

export async function hostedSignedInUser(
  options?: HostedRequestOptions,
): Promise<{ id: string; name: string | null } | null> {
  const result = await taskIdentityResult(options)
  return result.unauthorized
    ? null
    : {
        id: result.value.userId as string,
        name: (result.value.userName as string | null | undefined) ?? null,
      }
}
