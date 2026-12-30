import { PLATFORM_SLUG } from '../../shared/brand.ts'
import {
  HOSTED_COMMENT_TABLE,
  HOSTED_DAY_TABLE,
  HOSTED_DOCUMENT_TABLE,
  HOSTED_INTERVAL_TABLE,
  HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE,
  HOSTED_NOTE_TABLE,
  HOSTED_STATUS_EVENT_TABLE,
  HOSTED_TASK_TABLE,
} from '../../shared/hosted-hub-tables.ts'
import { hasRecordIdShape } from '../../shared/record-id.ts'
import { TASK_SOURCES, type TaskSource } from '../../shared/task-source.ts'

export const PUSHABLE_HUB_CHANGE_TABLES = [
  HOSTED_TASK_TABLE,
  HOSTED_STATUS_EVENT_TABLE,
  HOSTED_COMMENT_TABLE,
  HOSTED_DOCUMENT_TABLE,
  HOSTED_INTERVAL_TABLE,
  HOSTED_DAY_TABLE,
  HOSTED_NOTE_TABLE,
  HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE,
] as const

export const SYNCED_HUB_CHANGE_TABLES: ReadonlySet<string> = new Set([
  HOSTED_INTERVAL_TABLE,
  HOSTED_DAY_TABLE,
])

export type PushableHubChangeTable = (typeof PUSHABLE_HUB_CHANGE_TABLES)[number]

export const GUARDED_REVISION_FIELDS = {
  [HOSTED_TASK_TABLE]: 'revision',
  [HOSTED_COMMENT_TABLE]: 'revision',
  [HOSTED_DOCUMENT_TABLE]: 'version',
  [HOSTED_NOTE_TABLE]: 'revision',
} as const

export type GuardedPushTable = keyof typeof GUARDED_REVISION_FIELDS

export function guardedChangeSubject(
  table: string,
  row: Record<string, unknown> | null,
): string | null {
  const value =
    table === HOSTED_NOTE_TABLE ? (row?.project ?? row?.project_name) : (row?.key ?? row?.task_key)
  if (value === undefined || value === null || String(value).trim() === '') return null
  return String(value)
}

export function guardedChangeShowCommand(
  table: string,
  row: Record<string, unknown> | null,
): string | null {
  const subject = guardedChangeSubject(table, row)
  if (!subject) return null
  return table === HOSTED_NOTE_TABLE
    ? `${PLATFORM_SLUG} note list --project ${subject}`
    : `${PLATFORM_SLUG} task show ${subject}`
}

export const PUSHABLE_HUB_DELETE_ACCEPTANCE = {
  [HOSTED_TASK_TABLE]: false,
  [HOSTED_STATUS_EVENT_TABLE]: false,
  [HOSTED_COMMENT_TABLE]: false,
  [HOSTED_DOCUMENT_TABLE]: true,
  [HOSTED_INTERVAL_TABLE]: true,
  [HOSTED_DAY_TABLE]: true,
  [HOSTED_NOTE_TABLE]: true,
  [HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE]: false,
} as const satisfies Record<PushableHubChangeTable, boolean>

type DeleteAcceptingTable = {
  [Table in keyof typeof PUSHABLE_HUB_DELETE_ACCEPTANCE]: (typeof PUSHABLE_HUB_DELETE_ACCEPTANCE)[Table] extends true
    ? Table
    : never
}[keyof typeof PUSHABLE_HUB_DELETE_ACCEPTANCE]

function acceptsDelete(table: PushableHubChangeTable): table is DeleteAcceptingTable {
  return PUSHABLE_HUB_DELETE_ACCEPTANCE[table]
}

export type PushedStatusEvent = {
  id: string
  task_key: string
  task_id?: string | null
  project_name: string
  projectId?: string | null
  at: string
  from_status: string | null
  to_status: string
  created_at: string
  updated_at: string
  deleted_at: string | null
  actor_user_id?: string | null
  actor_name?: string | null
  agent?: string | null
  run_id?: string | null
}

export type PushedInterval = {
  id: string
  task_key: string | null
  task_id?: string | null
  project_name: string | null
  projectId?: string | null
  source: string
  agent: string | null
  job: string | null
  start_at: string
  end_at: string
  claude_tokens: number
  vendor_tokens: number
  vendor_cost_usd: number | null
  ref: string
  via: string | null
  open: number
  session_id: string | null
  user_id: string | null
}

export type PushedDay = {
  id: string
  machine_id: string
  day: string
  claude_tokens: number
  cache_read: number
  messages: number
  tasks: number
  canon_tokens: number
  other_tokens: number
  commits: number
  files: number
  lines_product: number
  lines_test: number
  lines_docs: number
  lines_config: number
  lines_generated: number
  collected_at: string
}

export type PushedNote = {
  id: string
  number: number
  project: string
  project_name: string
  projectId?: string | null
  text: string
  area: string | null
  anchors: string
  sightings: number
  created_at: string
  last_seen_at: string
  stale_at: string | null
  stale_reason: string | null
  promoted_task: string | null
  promoted_task_id: string | null
  updated_at: string
  deleted_at: string | null
  revision?: number
}

export type PushedNoteAcknowledgement = {
  id: string
  project_name: string
  projectId?: string | null
  note_id: string
  session_id: string
  acknowledged_at: string
  sightings: number
  created_at: string
  updated_at: string
  deleted_at: string | null
}

const HOSTED_NOTE_UPDATE_COLUMNS = [
  'anchors',
  'last_seen_at',
  'stale_at',
  'stale_reason',
  'promoted_task',
  'promoted_task_id',
] as const

const TASK_STATUS_CATEGORIES = ['open', 'active', 'review', 'done', 'dropped'] as const
type TaskStatusCategory = (typeof TASK_STATUS_CATEGORIES)[number]

export type PushedTask = {
  id: string
  key: string
  project: string
  project_name: string
  projectId?: string | null
  title: string | null
  status: string | null
  status_category: TaskStatusCategory | null
  parent_key: string | null
  parent_id?: string | null
  body: string | null
  assignee: string | null
  opened_at: string | null
  closed_at: string | null
  source: TaskSource
  first_seen: string
  last_seen: string
  created_at: string
  updated_at: string
  deleted_at: string | null
  next_document_number: number
  retired_reason?: string | null
  revision?: number
}

export type PushedComment = {
  id: string
  task_key: string
  task_id?: string | null
  project_name: string
  projectId?: string | null
  body: string
  created_at: string
  updated_at: string
  deleted_at: string | null
  actor_user_id?: string | null
  actor_name?: string | null
  agent?: string | null
  run_id?: string | null
  revision?: number
}
export type PushedDocument = {
  id: string
  number: number | null
  task_key: string
  task_id?: string | null
  project_name: string
  projectId?: string | null
  role: string | null
  title: string
  body: string
  version: string
  created_at: string
  updated_at: string
  deleted_at: string | null
}

type PushedRecordRow =
  | PushedStatusEvent
  | PushedInterval
  | PushedDay
  | PushedNote
  | PushedNoteAcknowledgement
  | PushedTask
  | PushedComment
  | PushedDocument
type PushedRecordKey<Row> = Row extends Row ? keyof Row : never
type RecordTimestampField =
  | Extract<PushedRecordKey<PushedRecordRow>, `${string}_at`>
  | 'at'
  | 'first_seen'
  | 'last_seen'
const exactRecordTimestampFields = <const Fields extends readonly RecordTimestampField[]>(
  fields: Exclude<RecordTimestampField, Fields[number]> extends never ? Fields : never,
) => fields
export const RECORD_TIMESTAMP_FIELDS = exactRecordTimestampFields([
  'at',
  'acknowledged_at',
  'closed_at',
  'collected_at',
  'created_at',
  'deleted_at',
  'end_at',
  'first_seen',
  'last_seen',
  'last_seen_at',
  'opened_at',
  'stale_at',
  'start_at',
  'updated_at',
] as const)

const HOSTED_COMMENT_UPDATE_COLUMNS = [
  'task_key',
  'task_id',
  'body',
  'updated_at',
  'deleted_at',
  'actor_user_id',
  'actor_name',
  'agent',
  'run_id',
] as const
const HOSTED_DOCUMENT_UPDATE_COLUMNS = ['role', 'title', 'body', 'version'] as const

const HOSTED_TASK_UPDATE_COLUMNS = [
  'title',
  'status',
  'status_category',
  'retired_reason',
  'parent_key',
  'body',
  'assignee',
  'opened_at',
  'updated_at',
] as const satisfies readonly (keyof PushedTask)[]

export type HostedTaskUpdateColumn = (typeof HOSTED_TASK_UPDATE_COLUMNS)[number]

type HostedPushGuards = {
  change_id?: string
  expected_revision?: number | string
  from?: Record<string, unknown>
  /** The shape refusals the writer's override already passed for this change. */
  passedRefusals?: string[]
}

type HostedPushOperation =
  | { table: PushableHubChangeTable; id: string; op: 'delete' }
  | {
      table: typeof HOSTED_TASK_TABLE
      id: string
      op: 'upsert'
      row: PushedTask
      fields?: string[] | null
    }
  | {
      table: typeof HOSTED_COMMENT_TABLE
      id: string
      op: 'upsert'
      row: PushedComment
      fields?: string[] | null
    }
  | {
      table: typeof HOSTED_DOCUMENT_TABLE
      id: string
      op: 'upsert'
      row: PushedDocument
      fields?: string[] | null
    }
  | {
      table: typeof HOSTED_STATUS_EVENT_TABLE
      id: string
      op: 'upsert'
      row: PushedStatusEvent
    }
  | { table: typeof HOSTED_INTERVAL_TABLE; id: string; op: 'upsert'; row: PushedInterval }
  | { table: typeof HOSTED_INTERVAL_TABLE; id: string; op: 'delete' }
  | { table: typeof HOSTED_DAY_TABLE; id: string; op: 'upsert'; row: PushedDay }
  | {
      table: typeof HOSTED_NOTE_TABLE
      id: string
      op: 'upsert'
      row: PushedNote
      fields: string[]
    }
  | { table: typeof HOSTED_NOTE_TABLE; id: string; op: 'delete' }
  | {
      table: typeof HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE
      id: string
      op: 'upsert'
      row: PushedNoteAcknowledgement
    }

export type HostedPushChange = HostedPushGuards & HostedPushOperation

export type ParsedHostedPushChange = HostedPushGuards &
  (
    | Exclude<HostedPushOperation, { op: 'delete' }>
    | { table: DeleteAcceptingTable; id: string; op: 'delete' }
  )

export const DAY_IDENTITY_CONFLICT_CODE = 'day-identity-conflict' as const

export type HostedPushOutcome =
  | {
      id: string
      status: 'applied' | 'duplicate'
      adoptedId?: string
      replacedId?: string
      reason?: string
    }
  | {
      id: string
      status: 'rejected'
      reason: string
      conflict?: {
        code: typeof DAY_IDENTITY_CONFLICT_CODE
        day: string
        incomingId: string
        existingId: string
        machineId: string | null
      }
    }

type ParsedHostedPushItem =
  | { input: ParsedHostedPushChange }
  | { outcome: Extract<HostedPushOutcome, { status: 'rejected' }> }

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const nullableString = (value: unknown): value is string | null =>
  value === null || typeof value === 'string'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const isTimestamp = (value: unknown): value is string =>
  typeof value === 'string' && TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value))

function rejected(id: string, reason: string): ParsedHostedPushItem {
  return { outcome: { id, status: 'rejected', reason } }
}

function optionalUuidError(
  row: Record<string, unknown>,
  field: string,
  table: PushableHubChangeTable,
): string | null {
  const value = row[field]
  return value !== undefined && value !== null && (typeof value !== 'string' || !UUID.test(value))
    ? `${table} row.${field} must be a UUID, null, or absent`
    : null
}

function invalidAttributionField(
  row: Record<string, unknown>,
  table: PushableHubChangeTable,
): string | null {
  for (const field of ['actor_user_id', 'actor_name', 'agent', 'run_id'] as const)
    if (row[field] !== undefined && !nullableString(row[field]))
      return `${table} row.${field} must be a string, null, or absent`
  return null
}

function invalidStatusTimestamp(row: Record<string, unknown>, table: PushableHubChangeTable) {
  for (const field of ['at', 'created_at', 'updated_at'] as const)
    if (!isTimestamp(row[field])) return `${table} row.${field} must be an ISO timestamp`
  return null
}

function parseStatusEventRow(
  value: unknown,
  id: string,
  table: PushableHubChangeTable,
): PushedStatusEvent | string {
  const row = object(value)
  if (!row) return `${table} upsert requires a row`
  if (row.id !== id) return `${table} upsert requires a row whose id matches the pointer`
  const stringFields = ['task_key', 'project_name', 'to_status'] as const
  for (const field of stringFields)
    if (typeof row[field] !== 'string') return `${table} row.${field} must be a string`
  const taskIdError = optionalUuidError(row, 'task_id', table)
  if (taskIdError) return taskIdError
  if (!nullableString(row.from_status)) return `${table} row.from_status must be a string or null`
  const attributionError = invalidAttributionField(row, table)
  if (attributionError) return attributionError
  const timestampError = invalidStatusTimestamp(row, table)
  if (timestampError) return timestampError
  if (row.deleted_at !== null && !isTimestamp(row.deleted_at))
    return `${table} row.deleted_at must be an ISO timestamp or null`
  return {
    ...row,
    actor_user_id: row.actor_user_id ?? null,
    actor_name: row.actor_name ?? null,
    agent: row.agent ?? null,
    run_id: row.run_id ?? null,
  } as PushedStatusEvent
}

function parseTaskRow(value: unknown, id: string): PushedTask | string {
  const row = object(value)
  if (!row) return `${HOSTED_TASK_TABLE} upsert requires a row`
  if (row.id !== id)
    return `${HOSTED_TASK_TABLE} upsert requires a row whose id matches the pointer`
  const fieldError = taskFieldError(row)
  if (fieldError) return fieldError
  const referenceError = taskReferenceError(row)
  if (referenceError) return referenceError
  const timestampError = taskTimestampError(row)
  if (timestampError) return timestampError
  if (!TASK_SOURCES.includes(row.source as TaskSource))
    return `${HOSTED_TASK_TABLE} row.source must be ${TASK_SOURCES.join(' or ')}`
  if (!Number.isSafeInteger(row.next_document_number) || Number(row.next_document_number) < 1)
    return `${HOSTED_TASK_TABLE} row.next_document_number must be a positive safe integer`
  return row as PushedTask
}

function evidenceFieldError(
  row: Record<string, unknown>,
  table: typeof HOSTED_INTERVAL_TABLE | typeof HOSTED_DAY_TABLE,
  strings: readonly string[],
  nullable: readonly string[],
  numbers: readonly string[],
): string | null {
  for (const field of strings)
    if (typeof row[field] !== 'string') return `${table} row.${field} must be a string`
  for (const field of nullable)
    if (!nullableString(row[field])) return `${table} row.${field} must be a string or null`
  for (const field of numbers)
    if (typeof row[field] !== 'number' || !Number.isFinite(row[field]))
      return `${table} row.${field} must be a finite number`
  return null
}

function parseIntervalRow(value: unknown, id: string): PushedInterval | string {
  const row = object(value)
  if (!row) return `${HOSTED_INTERVAL_TABLE} upsert requires a row`
  if (row.id !== id)
    return `${HOSTED_INTERVAL_TABLE} upsert requires a row whose id matches the pointer`
  const error = evidenceFieldError(
    row,
    HOSTED_INTERVAL_TABLE,
    ['source', 'start_at', 'end_at', 'ref'],
    ['task_key', 'project_name', 'agent', 'job', 'via', 'session_id', 'user_id'],
    ['claude_tokens', 'vendor_tokens', 'open'],
  )
  if (error) return error
  if (
    row.vendor_cost_usd !== null &&
    (typeof row.vendor_cost_usd !== 'number' || !Number.isFinite(row.vendor_cost_usd))
  )
    return `${HOSTED_INTERVAL_TABLE} row.vendor_cost_usd must be a finite number or null`
  for (const field of ['start_at', 'end_at'] as const)
    if (!isTimestamp(row[field]))
      return `${HOSTED_INTERVAL_TABLE} row.${field} must be an ISO timestamp`
  if (typeof row.user_id === 'string' && !UUID.test(row.user_id))
    return `${HOSTED_INTERVAL_TABLE} row.user_id must be a UUID, null, or absent`
  const taskIdError = optionalUuidError(row, 'task_id', HOSTED_INTERVAL_TABLE)
  if (taskIdError) return taskIdError
  return row as PushedInterval
}

function parseDayRow(value: unknown, id: string): PushedDay | string {
  const row = object(value)
  if (!row) return `${HOSTED_DAY_TABLE} upsert requires a row`
  if (row.id !== id) return `${HOSTED_DAY_TABLE} upsert requires a row whose id matches the pointer`
  const error = evidenceFieldError(
    row,
    HOSTED_DAY_TABLE,
    ['machine_id', 'day', 'collected_at'],
    [],
    [
      'claude_tokens',
      'cache_read',
      'messages',
      'tasks',
      'canon_tokens',
      'other_tokens',
      'commits',
      'files',
      'lines_product',
      'lines_test',
      'lines_docs',
      'lines_config',
      'lines_generated',
    ],
  )
  if (error) return error
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.day as string))
    return `${HOSTED_DAY_TABLE} row.day must be a date`
  if (!UUID.test(row.machine_id as string))
    return `${HOSTED_DAY_TABLE} row.machine_id must be a UUID`
  if (!isTimestamp(row.collected_at))
    return `${HOSTED_DAY_TABLE} row.collected_at must be an ISO timestamp`
  return row as PushedDay
}

function taskFieldError(row: Record<string, unknown>): string | null {
  for (const field of ['key', 'project', 'project_name'] as const)
    if (typeof row[field] !== 'string') return `${HOSTED_TASK_TABLE} row.${field} must be a string`
  for (const field of ['title', 'status', 'parent_key', 'body', 'assignee'] as const)
    if (!nullableString(row[field]))
      return `${HOSTED_TASK_TABLE} row.${field} must be a string or null`
  if (row.retired_reason !== undefined && !nullableString(row.retired_reason))
    return `${HOSTED_TASK_TABLE} row.retired_reason must be a string, null, or absent`
  if (
    row.status_category !== null &&
    !TASK_STATUS_CATEGORIES.includes(row.status_category as TaskStatusCategory)
  )
    return `${HOSTED_TASK_TABLE} row.status_category must be open, active, review, done, dropped, or null`
  return null
}

function taskReferenceError(row: Record<string, unknown>): string | null {
  if (row.parent_id !== undefined && !nullableString(row.parent_id))
    return `${HOSTED_TASK_TABLE} row.parent_id must be a string, null, or absent`
  if (typeof row.parent_id === 'string' && !UUID.test(row.parent_id))
    return `${HOSTED_TASK_TABLE} row.parent_id must be a UUID, null, or absent`
  return null
}

function taskTimestampError(row: Record<string, unknown>): string | null {
  for (const field of ['opened_at', 'closed_at', 'deleted_at'] as const)
    if (row[field] !== null && !isTimestamp(row[field]))
      return `${HOSTED_TASK_TABLE} row.${field} must be an ISO timestamp or null`
  for (const field of ['first_seen', 'last_seen', 'created_at', 'updated_at'] as const)
    if (!isTimestamp(row[field]))
      return `${HOSTED_TASK_TABLE} row.${field} must be an ISO timestamp`
  return null
}

function parseTaskUpsert(input: Record<string, unknown> & { id: string }): ParsedHostedPushItem {
  const id = input.id
  const row = parseTaskRow(input.row, id)
  if (typeof row === 'string') return rejected(id, row)
  const fields = parseFields(input.fields, HOSTED_TASK_UPDATE_COLUMNS, HOSTED_TASK_TABLE)
  if (typeof fields === 'string') return rejected(id, fields)
  if (fields?.includes('retired_reason') && !Object.hasOwn(row, 'retired_reason'))
    return rejected(
      id,
      `${HOSTED_TASK_TABLE} row.retired_reason must be present when fields includes retired_reason`,
    )
  return {
    input: {
      table: HOSTED_TASK_TABLE,
      id,
      op: 'upsert',
      row,
      ...(fields === null ? {} : { fields }),
    },
  }
}

function childRowError(
  row: Record<string, unknown>,
  id: string,
  table: typeof HOSTED_COMMENT_TABLE | typeof HOSTED_DOCUMENT_TABLE,
): string | null {
  if (row.id !== id) return `${table} upsert requires a row whose id matches the pointer`
  for (const field of ['task_key', 'project_name', 'created_at', 'updated_at'] as const)
    if (typeof row[field] !== 'string') return `${table} row.${field} must be a string`
  const taskIdError = optionalUuidError(row, 'task_id', table)
  if (taskIdError) return taskIdError
  for (const field of ['created_at', 'updated_at'] as const)
    if (!isTimestamp(row[field])) return `${table} row.${field} must be an ISO timestamp`
  if (row.deleted_at !== null && !isTimestamp(row.deleted_at))
    return `${table} row.deleted_at must be an ISO timestamp or null`
  return null
}

function parseCommentRow(value: unknown, id: string): PushedComment | string {
  const row = object(value)
  if (!row) return `${HOSTED_COMMENT_TABLE} upsert requires a row`
  const error = childRowError(row, id, HOSTED_COMMENT_TABLE)
  if (error) return error
  if (typeof row.body !== 'string') return `${HOSTED_COMMENT_TABLE} row.body must be a string`
  for (const field of ['actor_user_id', 'actor_name', 'agent', 'run_id'] as const)
    if (row[field] !== undefined && !nullableString(row[field]))
      return `${HOSTED_COMMENT_TABLE} row.${field} must be a string, null, or absent`
  return {
    ...row,
    actor_user_id: row.actor_user_id ?? null,
    actor_name: row.actor_name ?? null,
    agent: row.agent ?? null,
    run_id: row.run_id ?? null,
  } as PushedComment
}

function parseDocumentRow(value: unknown, id: string): PushedDocument | string {
  const row = object(value)
  if (!row) return `${HOSTED_DOCUMENT_TABLE} upsert requires a row`
  const error = childRowError(row, id, HOSTED_DOCUMENT_TABLE)
  if (error) return error
  if (row.number !== null && (!Number.isSafeInteger(row.number) || Number(row.number) < 1))
    return `${HOSTED_DOCUMENT_TABLE} row.number must be a positive safe integer or null`
  if (!nullableString(row.role)) return `${HOSTED_DOCUMENT_TABLE} row.role must be a string or null`
  for (const field of ['title', 'body', 'version'] as const)
    if (typeof row[field] !== 'string')
      return `${HOSTED_DOCUMENT_TABLE} row.${field} must be a string`
  return row as PushedDocument
}

function parseTaskChildUpsert(
  input: Record<string, unknown> & { id: string },
  table: typeof HOSTED_COMMENT_TABLE | typeof HOSTED_DOCUMENT_TABLE,
): ParsedHostedPushItem {
  const row =
    table === HOSTED_COMMENT_TABLE
      ? parseCommentRow(input.row, input.id)
      : parseDocumentRow(input.row, input.id)
  if (typeof row === 'string') return rejected(input.id, row)
  const allowed =
    table === HOSTED_COMMENT_TABLE ? HOSTED_COMMENT_UPDATE_COLUMNS : HOSTED_DOCUMENT_UPDATE_COLUMNS
  const fields = parseFields(input.fields, allowed, table)
  if (typeof fields === 'string') return rejected(input.id, fields)
  if (table === HOSTED_COMMENT_TABLE)
    return {
      input: {
        table,
        id: input.id,
        op: 'upsert',
        row: row as PushedComment,
        ...(fields === null ? {} : { fields }),
      },
    }
  return {
    input: {
      table,
      id: input.id,
      op: 'upsert',
      row: row as PushedDocument,
      ...(fields === null ? {} : { fields }),
    },
  }
}

function parseEvidenceUpsert(
  input: Record<string, unknown> & { id: string },
  table: typeof HOSTED_INTERVAL_TABLE | typeof HOSTED_DAY_TABLE,
): ParsedHostedPushItem {
  const id = input.id
  if (table === HOSTED_INTERVAL_TABLE) {
    const row = parseIntervalRow(input.row, id)
    if (typeof row === 'string') return rejected(id, row)
    return { input: { table, id, op: 'upsert', row } }
  }
  if (table === HOSTED_DAY_TABLE) {
    const row = parseDayRow(input.row, id)
    if (typeof row === 'string') return rejected(id, row)
    return { input: { table, id, op: 'upsert', row } }
  }
  return rejected(id, `${table} is not evidence`)
}

function parseNoteRow(value: unknown, id: string): PushedNote | string {
  const row = object(value)
  if (!row) return `${HOSTED_NOTE_TABLE} upsert requires a row`
  if (row.id !== id)
    return `${HOSTED_NOTE_TABLE} upsert requires a row whose id matches the pointer`
  const fieldError = noteFieldError(row)
  if (fieldError) return fieldError
  const anchorError = noteAnchorError(row.anchors)
  if (anchorError) return anchorError
  return row as PushedNote
}

function noteFieldError(row: Record<string, unknown>): string | null {
  for (const field of ['project', 'project_name', 'text', 'anchors'] as const)
    if (typeof row[field] !== 'string') return `${HOSTED_NOTE_TABLE} row.${field} must be a string`
  for (const field of [
    'area',
    'stale_reason',
    'promoted_task',
    'promoted_task_id',
    'deleted_at',
  ] as const)
    if (!nullableString(row[field]))
      return `${HOSTED_NOTE_TABLE} row.${field} must be a string or null`
  if (!Number.isSafeInteger(row.number) || Number(row.number) < 1)
    return `${HOSTED_NOTE_TABLE} row.number must be a positive safe integer`
  if (!Number.isSafeInteger(row.sightings) || Number(row.sightings) < 0)
    return `${HOSTED_NOTE_TABLE} row.sightings must be a non-negative safe integer`
  for (const field of ['created_at', 'last_seen_at', 'updated_at'] as const)
    if (!isTimestamp(row[field]))
      return `${HOSTED_NOTE_TABLE} row.${field} must be an ISO timestamp`
  if (row.stale_at !== null && !isTimestamp(row.stale_at))
    return `${HOSTED_NOTE_TABLE} row.stale_at must be an ISO timestamp or null`
  return null
}

function noteAnchorError(value: unknown): string | null {
  try {
    const anchors = JSON.parse(value as string)
    if (!Array.isArray(anchors)) throw new Error()
    for (const anchor of anchors) {
      const value = object(anchor)
      if (!value) throw new Error()
      if (value.id !== undefined && (typeof value.id !== 'string' || !UUID.test(value.id)))
        return `${HOSTED_NOTE_TABLE} row.anchors contains an invalid id`
    }
  } catch {
    return `${HOSTED_NOTE_TABLE} row.anchors must be a JSON array`
  }
  return null
}

function parseAcknowledgementRow(value: unknown, id: string): PushedNoteAcknowledgement | string {
  const row = object(value)
  if (!row) return `${HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE} upsert requires a row`
  if (row.id !== id)
    return `${HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE} upsert requires a row whose id matches the pointer`
  for (const field of ['project_name', 'note_id', 'session_id'] as const)
    if (typeof row[field] !== 'string')
      return `${HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE} row.${field} must be a string`
  if (!UUID.test(row.note_id as string))
    return `${HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE} row.note_id must be a UUID`
  for (const field of ['acknowledged_at', 'created_at', 'updated_at'] as const)
    if (!isTimestamp(row[field]))
      return `${HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE} row.${field} must be an ISO timestamp`
  if (!Number.isSafeInteger(row.sightings) || Number(row.sightings) < 0)
    return `${HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE} row.sightings must be a non-negative safe integer`
  return row as PushedNoteAcknowledgement
}

function parseHostedUpsert(
  input: Record<string, unknown> & { id: string },
  table: PushableHubChangeTable,
): ParsedHostedPushItem {
  if (table === HOSTED_TASK_TABLE) return parseTaskUpsert(input)
  if (table === HOSTED_NOTE_TABLE) return parseNoteUpsert(input)
  if (table === HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE) {
    const row = parseAcknowledgementRow(input.row, input.id)
    return typeof row === 'string'
      ? rejected(input.id, row)
      : { input: { table, id: input.id, op: 'upsert', row } }
  }
  if (table === HOSTED_COMMENT_TABLE || table === HOSTED_DOCUMENT_TABLE)
    return parseTaskChildUpsert(input, table)
  if (table === HOSTED_INTERVAL_TABLE || table === HOSTED_DAY_TABLE)
    return parseEvidenceUpsert(input, table)
  const row = parseStatusEventRow(input.row, input.id, table)
  if (typeof row === 'string') return rejected(input.id, row)
  return { input: { table, id: input.id, op: 'upsert', row } }
}

function parseNoteUpsert(input: Record<string, unknown> & { id: string }): ParsedHostedPushItem {
  const row = parseNoteRow(input.row, input.id)
  if (typeof row === 'string') return rejected(input.id, row)
  if (input.fields === undefined || input.fields === null)
    return rejected(input.id, `${HOSTED_NOTE_TABLE} upsert requires fields`)
  const fields = parseFields(input.fields, HOSTED_NOTE_UPDATE_COLUMNS, HOSTED_NOTE_TABLE)
  if (typeof fields === 'string' || fields === null)
    return rejected(
      input.id,
      typeof fields === 'string' ? fields : `${HOSTED_NOTE_TABLE} upsert requires fields`,
    )
  return { input: { table: HOSTED_NOTE_TABLE, id: input.id, op: 'upsert', row, fields } }
}

function parseFields(
  value: unknown,
  allowed: readonly string[],
  table: string,
): string[] | null | string {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value) || value.some((field) => typeof field !== 'string'))
    return `${table} fields must be a JSON array of column names or null`
  const unknown = value.find((field) => !allowed.includes(field as string))
  if (unknown) return `${table} fields contains unknown column ${String(unknown)}`
  return [...new Set(value as string[])]
}

function parseHostedPushItemContent(value: unknown): ParsedHostedPushItem {
  const input = object(value)
  const id = typeof input?.id === 'string' ? input.id : String(input?.id ?? '')
  if (!input) return rejected(id, 'pushed change must be an object')
  if (typeof input.id !== 'string' || input.id.length === 0)
    return rejected(id, 'pushed change id must be a non-empty string')
  if (!UUID.test(input.id)) return rejected(id, 'pushed change id must be a UUID')
  if (!PUSHABLE_HUB_CHANGE_TABLES.includes(input.table as PushableHubChangeTable))
    return rejected(
      id,
      `table ${String(input.table)} is not accepted; accepted tables: ${PUSHABLE_HUB_CHANGE_TABLES.join(', ')}`,
    )
  if (input.op !== 'upsert' && input.op !== 'delete')
    return rejected(id, 'operation must be upsert or delete')
  const table = input.table as PushableHubChangeTable
  if (input.op === 'upsert')
    return parseHostedUpsert(input as Record<string, unknown> & { id: string }, table)
  if (!acceptsDelete(table)) return rejected(id, `${table} does not accept delete`)
  return { input: { table, id: input.id, op: 'delete' } }
}

type ParsedExpectedRevision =
  | { ok: true; value: number | string | undefined }
  | { ok: false; error: string }

function parseExpectedRevision(
  value: unknown,
  table: PushableHubChangeTable,
): ParsedExpectedRevision {
  if (value === undefined) return { ok: true, value: undefined }
  const revisionField = GUARDED_REVISION_FIELDS[table as GuardedPushTable]
  if (revisionField === 'version')
    return typeof value === 'string' || value === 0
      ? { ok: true, value }
      : { ok: false, error: `${table} expected_revision must be a string or zero` }
  if (revisionField !== 'revision')
    return { ok: false, error: `${table} does not accept expected_revision` }
  return Number.isSafeInteger(value) && Number(value) >= 0
    ? { ok: true, value: value as number }
    : { ok: false, error: `${table} expected_revision must be a non-negative safe integer` }
}

function parseFrom(
  value: unknown,
  input: ParsedHostedPushChange,
): Record<string, unknown> | undefined | string {
  if (value === undefined) return undefined
  const from = object(value)
  if (!from) return `${input.table} from must be a JSON object`
  const fields = 'fields' in input && Array.isArray(input.fields) ? input.fields : []
  const unknown = Object.keys(from).find((field) => !fields.includes(field))
  return unknown ? `${input.table} from contains ${unknown}, which is not in fields` : from
}

function parsePushGuards(wire: Record<string, unknown>, input: ParsedHostedPushChange) {
  const changeId = wire.change_id
  if (changeId !== undefined && (typeof changeId !== 'string' || !hasRecordIdShape(changeId)))
    return 'pushed change change_id must be a UUID'
  const parsedExpectedRevision = parseExpectedRevision(wire.expected_revision, input.table)
  if (!parsedExpectedRevision.ok) return parsedExpectedRevision.error
  const expectedRevision = parsedExpectedRevision.value
  const from = parseFrom(wire.from, input)
  if (typeof from === 'string') return from
  const passed = wire.passedRefusals
  if (
    passed !== undefined &&
    !(Array.isArray(passed) && passed.every((code) => typeof code === 'string'))
  )
    return `${input.table} passedRefusals must be an array of refusal codes`
  return {
    ...(changeId === undefined ? {} : { change_id: changeId }),
    ...(expectedRevision === undefined ? {} : { expected_revision: expectedRevision }),
    ...(from === undefined ? {} : { from }),
    ...(passed === undefined ? {} : { passedRefusals: passed as string[] }),
  } satisfies HostedPushGuards
}

export function parseHostedPushItem(value: unknown): ParsedHostedPushItem {
  const parsed = parseHostedPushItemContent(value)
  if ('outcome' in parsed) return parsed
  const guards = parsePushGuards(value as Record<string, unknown>, parsed.input)
  if (typeof guards === 'string') return rejected(parsed.input.id, guards)
  return { input: { ...parsed.input, ...guards } as ParsedHostedPushChange }
}
