import { HOSTED_STATUS_EVENT_TABLE, HOSTED_TASK_TABLE } from '../../shared/hosted-hub-tables.ts'
import { newRecordId } from '../../shared/record/schema.ts'
import { declaredProjectSpaceRemedy } from '../../shared/record-remedies.ts'
import type { HostedRefusalError } from './hosted-refusal.ts'
import { HostedSessionTransportError } from './hosted-session-send.ts'
import { HOSTED_UNREACHABLE_REMEDY, projectMappedToHostedSpace } from './hosted-write-mode.ts'
import { passedRefusalsField } from './hosted-write-shape.ts'
import { projectRecordIdFor } from './project-record-id.ts'
import { projects } from './projects.ts'
import type {
  HostedPushChange,
  PushedComment,
  PushedStatusEvent,
  PushedTask,
} from './push-contract.ts'
import type { Attribution } from './task-attribution.ts'
import {
  hostedGetTask,
  hostedListDocuments,
  hostedListTasks,
  isMissingHostedTask,
} from './task-client.ts'
import { formatTaskDocumentLabel } from './task-document-label.ts'
import { documentRole } from './task-document-role.ts'
import type { TaskDocument, TaskDocumentRecord } from './task-document-types.ts'
import { missingTaskError, type TaskScope } from './task-identity.ts'
import type { TaskRow } from './task-row.ts'
import type { TaskChanges, TaskComment } from './task-types.ts'
import { type HostedTaskWriteOptions, hostedTaskWriteOptions } from './task-write-destination.ts'

export type HostedTaskDetail = {
  task: import('./hosted-tasks.ts').HostedTask
  comments: import('./hosted-tasks.ts').HostedComment[]
  documents: import('./hosted-tasks.ts').HostedDocument[]
}

export function hostedTaskRow(row: import('./hosted-tasks.ts').HostedTask): TaskRow {
  return {
    record_id: row.id,
    external_id: null,
    key: row.key,
    project: row.project,
    project_record_id: row.projectId ?? row.project_id ?? projectRecordIdFor(row.project),
    title: row.title,
    status: row.status,
    status_category: row.status_category,
    parent_key: row.parent_key,
    parent_record_id: row.parent_id ?? null,
    body: row.body,
    assignee: row.assignee,
    opened_at: row.opened_at,
    closed_at: row.closed_at,
    updated_at: row.updated_at,
    source: row.source,
    first_seen: row.first_seen,
    last_seen: row.last_seen,
    next_document_number: row.next_document_number,
    retired_reason: row.retired_reason ?? null,
    revision: row.revision,
  }
}

export function hostedComment(row: import('./hosted-tasks.ts').HostedComment): TaskComment {
  return {
    id: row.id,
    task_key: row.task_key,
    task_record_id: row.task_id ?? '',
    body: row.body,
    created_at: row.created_at,
    actor_user_id: row.actor_user_id ?? null,
    actor_name: row.actor_name ?? null,
    agent: row.agent ?? null,
    run_id: row.run_id ?? null,
    updated_at: row.updated_at,
    deleted_at: row.deleted_at,
    revision: row.revision,
  }
}

export function hostedTaskDocumentSummary(
  row: import('./hosted-tasks.ts').HostedDocument,
): TaskDocument {
  return {
    id: row.id,
    number: row.number!,
    label: formatTaskDocumentLabel(row.task_key, row.number!),
    task_key: row.task_key,
    task_record_id: row.task_id ?? '',
    role: documentRole(row.role),
    title: row.title,
    updated_at: row.updated_at,
    body: row.body,
    version: row.version,
    created_at: row.created_at,
  }
}

function hostedProjects(project?: string) {
  const selected = project ? projects().filter((row) => row.name === project) : projects()
  const hosted = selected.filter((row) => projectMappedToHostedSpace(row.settings.space))
  const undeclared = selected.filter((row) => !projectMappedToHostedSpace(row.settings.space))
  if (project && undeclared.length) hostedTaskWriteOptions(project)
  if (!project && undeclared.length)
    console.error(
      `tasks for projects ${undeclared.map((row) => row.name).join(', ')} were not shown because they have no declared record space`,
    )
  return hosted
}

function hostedProjectSpaces(project?: string, hosted?: HostedTaskWriteOptions) {
  const spaces = new Map<string, ReturnType<typeof hostedTaskWriteOptions>>()
  for (const row of hostedProjects(project)) {
    const options = hostedTaskWriteOptions(row.name, hosted)
    if (!spaces.has(options.recordSpace)) spaces.set(options.recordSpace, options)
  }
  return spaces.values()
}

export async function listHostedTasks(filters: {
  project?: string
  status?: string
  parent?: string
}) {
  const rows = new Map<string, TaskRow>()
  for (const options of hostedProjectSpaces(filters.project)) {
    const page = await hostedListTasks(options, filters)
    for (const task of page.tasks) rows.set(task.id, hostedTaskRow(task))
  }
  return [...rows.values()].sort(
    (left, right) => left.project.localeCompare(right.project) || left.key.localeCompare(right.key),
  )
}

function noRecordSpaceRefusal(): string {
  const [first = '<project>', ...others] = projects().map((row) => row.name)
  const rest = others.length ? `, or the same for any of: ${others.join(', ')}` : ''
  return `no registered project declares a record space, so no task document could be read; run \`${declaredProjectSpaceRemedy(first)}\`${rest}`
}

/** A transport or server failure is worth retrying; any other refusal keeps its own remedy. */
function documentReadFailure(cause: unknown): unknown {
  if (!(cause instanceof Error)) return cause
  const { status } = cause as HostedRefusalError
  const retryable =
    cause instanceof HostedSessionTransportError || (status !== undefined && status >= 500)
  return retryable ? new Error(`${cause.message}. ${HOSTED_UNREACHABLE_REMEDY}`, { cause }) : cause
}

function hostedReadSpaces(project?: string, hosted?: HostedTaskWriteOptions, recordSpace?: string) {
  return recordSpace ? [{ ...hosted, recordSpace }] : [...hostedProjectSpaces(project, hosted)]
}

/** Every live document of the spaces the task reads cover. Refuses rather than answer from none. */
export async function listHostedTaskDocumentRecords(
  project?: string,
  hosted?: HostedTaskWriteOptions,
  recordSpace?: string,
): Promise<TaskDocumentRecord[]> {
  const spaces = hostedReadSpaces(project, hosted, recordSpace)
  if (!spaces.length) throw new Error(noRecordSpaceRefusal())
  const found = new Map<string, TaskDocumentRecord>()
  for (const options of spaces) {
    const documents = await hostedListDocuments(options, { project }).catch((cause) => {
      throw documentReadFailure(cause)
    })
    for (const row of documents)
      found.set(row.id, {
        id: row.id,
        project: row.project_name,
        task_key: row.task_key,
        task_record_id: row.task_id ?? null,
        number: row.number ?? null,
        role: row.role ?? null,
        title: row.title,
        body: row.body,
        version: row.version,
        created_at: row.created_at,
        updated_at: row.updated_at,
      })
  }
  return [...found.values()]
}

export async function showHostedTask(
  key: string,
  scope: TaskScope,
  hosted?: HostedTaskWriteOptions,
  recordSpace?: string,
) {
  const found = []
  const requests = hostedReadSpaces(scope.project, hosted, recordSpace).map((options) =>
    hostedGetTask(scope.recordId ?? key.toUpperCase(), options),
  )
  const results = await Promise.allSettled(requests)
  for (const result of results) {
    if (result.status === 'rejected') {
      if (isMissingHostedTask(result.reason)) continue
      const message = result.reason instanceof Error ? result.reason.message : String(result.reason)
      throw new Error(`${message}. ${HOSTED_UNREACHABLE_REMEDY}`)
    }
    const detail = result.value
    if (!scope.project || detail.task.project === scope.project) found.push(detail)
  }
  if (found.length !== 1) throw missingTaskError(key.toUpperCase())
  const detail = found[0]!
  return {
    task: hostedTaskRow(detail.task),
    comments: detail.comments.map(hostedComment),
    documents: detail.documents.map(hostedTaskDocumentSummary),
  }
}

function pushedTask(current: TaskRow, changes: TaskChanges, at: string): PushedTask {
  const category =
    changes.status === undefined
      ? current.status_category
      : (changes.status as TaskRow['status_category'])
  return {
    id: current.record_id,
    key: current.key,
    project: current.project,
    project_name: current.project,
    projectId: current.project_record_id ?? projectRecordIdFor(current.project),
    title: changes.title ?? current.title,
    status: category,
    status_category: category,
    parent_key: changes.parent === undefined ? current.parent_key : changes.parent,
    body: changes.body === undefined ? current.body : changes.body,
    assignee: changes.assignee === undefined ? current.assignee : changes.assignee,
    opened_at: current.opened_at,
    closed_at: category === 'done' ? (current.closed_at ?? at) : null,
    source: current.source,
    first_seen: current.first_seen,
    last_seen: at,
    created_at: current.first_seen,
    updated_at: at,
    deleted_at: null,
    next_document_number: current.next_document_number,
    retired_reason: current.retired_reason,
    revision: current.revision,
  }
}

function taskPatchGuards(current: TaskRow, changes: TaskChanges) {
  return {
    ...(changes.status !== undefined
      ? { status: current.status, status_category: current.status_category }
      : {}),
    ...(changes.parent !== undefined ? { parent_key: current.parent_key } : {}),
    ...(changes.assignee !== undefined ? { assignee: current.assignee } : {}),
  }
}

function taskChangeFields(changes: TaskChanges): string[] {
  return [
    ...(changes.title !== undefined ? ['title'] : []),
    ...(changes.status !== undefined ? ['status', 'status_category'] : []),
    ...(changes.parent !== undefined ? ['parent_key'] : []),
    ...(changes.body !== undefined ? ['body'] : []),
    ...(changes.assignee !== undefined ? ['assignee'] : []),
  ]
}

export function hostedTaskBatch(input: {
  current: TaskRow
  changes: TaskChanges
  category: TaskRow['status_category']
  at: string
  attribution: Attribution
  expectedRevision?: number
  passedRefusals?: readonly string[]
}): HostedPushChange[][] {
  const fields = taskChangeFields(input.changes)
  const guards = taskPatchGuards(input.current, input.changes)
  const task: HostedPushChange = {
    table: HOSTED_TASK_TABLE,
    id: input.current.record_id,
    op: 'upsert',
    row: pushedTask(input.current, input.changes, input.at),
    fields,
    ...(input.expectedRevision === undefined ? {} : { expected_revision: input.expectedRevision }),
    ...(Object.keys(guards).length ? { from: guards } : {}),
    ...passedRefusalsField(input.passedRefusals ?? []),
  }
  if (input.changes.status === undefined || input.current.status_category === input.category)
    return [[task]]
  const event = pushedStatusEvent(input.current, input.category!, input.at, input.attribution)
  return [[task], [{ table: HOSTED_STATUS_EVENT_TABLE, id: event.id, op: 'upsert', row: event }]]
}

function pushedStatusEvent(
  current: TaskRow,
  next: string,
  at: string,
  attribution: Attribution,
): PushedStatusEvent {
  return {
    id: newRecordId(),
    task_key: current.key,
    task_id: current.record_id,
    project_name: current.project,
    projectId: current.project_record_id ?? projectRecordIdFor(current.project),
    at,
    from_status: current.status_category,
    to_status: next,
    created_at: at,
    updated_at: at,
    deleted_at: null,
    actor_user_id: attribution.actorUserId,
    actor_name: attribution.actorName,
    agent: attribution.agent,
    run_id: attribution.runId,
  }
}

export function pushedComment(
  current: TaskRow,
  body: string,
  at: string,
  attribution: Attribution,
): PushedComment {
  return {
    id: newRecordId(),
    task_key: current.key,
    task_id: current.record_id,
    project_name: current.project,
    projectId: current.project_record_id ?? projectRecordIdFor(current.project),
    body,
    created_at: at,
    updated_at: at,
    deleted_at: null,
    actor_user_id: attribution.actorUserId,
    actor_name: attribution.actorName,
    agent: attribution.agent,
    run_id: attribution.runId,
  }
}

export function pushedCommentRevision(
  current: TaskRow,
  comment: TaskComment,
  changes: Partial<Pick<PushedComment, 'body' | 'deleted_at'>>,
  at: string,
): PushedComment {
  return {
    ...comment,
    id: comment.id,
    task_id: current.record_id,
    project_name: current.project,
    projectId: current.project_record_id ?? projectRecordIdFor(current.project),
    ...changes,
    updated_at: at,
  }
}
