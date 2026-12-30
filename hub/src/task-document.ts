import type { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { HOSTED_DOCUMENT_TABLE } from '../../shared/hosted-hub-tables.ts'
import { newRecordId } from '../../shared/record/schema.ts'
import { hasRecordIdShape } from '../../shared/record-id.ts'
import { FILED_ISSUE_REPORT_TITLE } from '../../shared/task-shape.ts'
import type { TaskSource } from '../../shared/task-source.ts'
import { db, nowIso, writeTransaction } from './db.ts'
import { sendHostedChanges } from './hosted-change-sender.ts'
import { applyHostedWriteLocally } from './hosted-local-apply.ts'
import { passedRefusalsField } from './hosted-write-shape.ts'
import { taskDocumentIdentityByNumber } from './identity/identity.ts'
import { keepLocalPreviousVersion } from './local-task-document-revision.ts'
import type { HostedPushChange, PushedDocument } from './push-contract.ts'
import { hostedCreateDocument, hostedGetTask } from './task-client.ts'
import { demoteOtherTaskDocumentRoleHolders } from './task-document-demotion.ts'
import {
  hostedTaskDescription,
  resolveHostedTaskDocument,
  resolveHostedTaskDocuments,
} from './task-document-hosted.ts'
import { formatTaskDocumentLabel, parseTaskDocumentLabel } from './task-document-label.ts'
import { keepsPreviousVersion } from './task-document-revision.ts'
import {
  type DocumentRoleCandidate,
  documentRole,
  documentRoleRefusal,
  type TaskDocumentRole,
} from './task-document-role.ts'
import {
  assertChangedDocumentShape,
  assertChangedRequirementsPlace,
  assertNewDocumentShape,
  assertNewRequirementsPlace,
} from './task-document-shape-check.ts'
import type { TaskDocument, TaskDocumentSummary } from './task-document-types.ts'
import {
  missingTaskRecordLine,
  resolveTask,
  type TaskScope,
  taskByRecordId,
  taskRecordId,
} from './task-identity.ts'
import { machineAttribution } from './task-machine-attribution.ts'
import {
  type HostedTaskWriteOptions,
  hostedTaskChangeSendOptions,
  hostedTaskWriteOptions,
  taskWriteMode,
} from './task-write-destination.ts'
import { assertFiledReportText } from './write-gate.ts'

type DocumentTask = {
  record_id: string
  key: string
  project: string
  source: TaskSource
  body: string | null
  next_document_number: number
}

const documentVersion = () => randomBytes(8).toString('hex')

function documentRecordId(value: string, scope: TaskScope = {}): string {
  if (hasRecordIdShape(value)) return value.toLowerCase()
  const label = parseTaskDocumentLabel(value)
  const taskId = resolveTask(db(), label.taskKey, scope.project)
  const recordId = taskDocumentIdentityByNumber(db(), taskId, label.number)
  if (!recordId)
    throw new Error(`no task document ${formatTaskDocumentLabel(label.taskKey, label.number)}`)
  return recordId
}

function withDocumentLabel<T extends Omit<TaskDocumentSummary, 'label'>>(
  row: T,
): T & { label: string } {
  return { ...row, label: formatTaskDocumentLabel(row.task_key, row.number) }
}

export function listLocalTaskDocuments(key: string, scope: TaskScope = {}): TaskDocumentSummary[] {
  const upper = key.toUpperCase()
  const recordId = taskRecordId(upper, scope)
  return db()
    .query<Omit<TaskDocumentSummary, 'label'>, [string]>(
      `SELECT record_id AS id, number, task_key, task_record_id, role, title, updated_at FROM task_document
      WHERE task_record_id = ? ORDER BY number`,
    )
    .all(recordId)
    .map(withDocumentLabel)
}

export function getLocalTaskDocument(value: string, scope: TaskScope = {}): TaskDocument {
  const id = documentRecordId(value, scope)
  const document = db()
    .query<Omit<TaskDocument, 'label'>, [string]>(
      `SELECT record_id AS id, number, task_key, task_record_id, role, title, body, version, created_at, updated_at
       FROM task_document WHERE record_id = ?`,
    )
    .get(id)
  if (!document) throw new Error(`no task document ${id}`)
  return withDocumentLabel(document)
}

export async function listTaskDocuments(
  key: string,
  scope: TaskScope = {},
  hosted?: HostedTaskWriteOptions,
): Promise<TaskDocumentSummary[]> {
  return (
    (await resolveHostedTaskDocuments(key, scope, hosted)) ?? listLocalTaskDocuments(key, scope)
  )
}

export async function getTaskDocument(
  value: string,
  scope: TaskScope = {},
  hosted?: HostedTaskWriteOptions,
): Promise<TaskDocument> {
  return (
    (await resolveHostedTaskDocument(value, scope, hosted))?.document ??
    getLocalTaskDocument(value, scope)
  )
}

type CreateDocumentInput = { task: string; title: string; body?: string; role?: string }

function taskDocumentFields(changes: {
  title?: string
  body?: string
  role?: string | null
}): string[] {
  return [
    ...(changes.title !== undefined ? ['title'] : []),
    ...(changes.role !== undefined ? ['role'] : []),
    ...(changes.body !== undefined ? ['body'] : []),
    'version',
  ]
}

function assertLocalRoleAvailable(
  conn: Database,
  taskRecordId: string,
  taskKey: string,
  role: TaskDocumentRole,
  documentId?: string,
) {
  const documents = conn
    .query<DocumentRoleCandidate, [string]>(
      `SELECT record_id AS id,number,role,title,version FROM task_document
       WHERE task_record_id = ?`,
    )
    .all(taskRecordId)
  const refusal = documentRoleRefusal(documents, taskKey, role, documentId)
  if (refusal) throw new Error(refusal)
}

async function assertHostedRoleAvailable(
  taskKey: string,
  role: TaskDocumentRole,
  options: ReturnType<typeof hostedTaskWriteOptions>,
  documentId?: string,
) {
  const { documents } = await hostedGetTask(taskKey, options)
  const candidates: DocumentRoleCandidate[] = documents.flatMap((document) =>
    document.number === null
      ? []
      : [
          {
            id: document.id,
            number: document.number,
            role: documentRole(document.role),
            title: document.title,
            version: document.version,
          },
        ],
  )
  const refusal = documentRoleRefusal(candidates, taskKey, role, documentId)
  if (refusal) throw new Error(refusal)
}

function createLocalTaskDocument(task: DocumentTask, input: CreateDocumentInput): TaskDocument {
  const at = nowIso()
  const recordId = newRecordId()
  const version = documentVersion()
  return writeTransaction((conn) => {
    const row = conn
      .query<DocumentTask, [string]>(`SELECT * FROM task WHERE record_id = ?`)
      .get(task.record_id)
    if (!row) throw new Error(missingTaskRecordLine(task.record_id))
    if (row.source !== 'local') throw new Error(`task ${row.key} is not local`)
    const number = row.next_document_number
    const role = documentRole(input.role)
    if (role) assertLocalRoleAvailable(conn, row.record_id, row.key, role)
    conn
      .query(`UPDATE task SET next_document_number = ? WHERE record_id = ?`)
      .run(number + 1, row.record_id)
    conn
      .query(
        `INSERT INTO task_document (record_id,task_key,task_record_id,number,role,title,body,version,created_at,updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        recordId,
        row.key,
        row.record_id,
        number,
        role,
        input.title,
        input.body ?? '',
        version,
        at,
        at,
      )
    return withDocumentLabel({
      id: recordId,
      number,
      task_key: row.key,
      task_record_id: row.record_id,
      role,
      title: input.title,
      body: input.body ?? '',
      version,
      created_at: at,
      updated_at: at,
    })
  })
}

async function createHostedTaskDocument(
  task: DocumentTask,
  input: CreateDocumentInput,
  hostedOptions?: HostedTaskWriteOptions,
  passed: readonly string[] = [],
): Promise<TaskDocument> {
  const version = documentVersion()
  const role = documentRole(input.role)
  const writeOptions = hostedTaskWriteOptions(task.project, hostedOptions)
  if (role) await assertHostedRoleAvailable(task.key, role, writeOptions)
  const hosted = await hostedCreateDocument(
    task.key,
    { title: input.title, body: input.body ?? '', role, version, ...passedRefusalsField(passed) },
    writeOptions,
  )
  if (hosted.number === null)
    throw new Error(`hosted task document ${hosted.id} for task ${task.key} has no number`)
  const hostedNumber = hosted.number
  const document = withDocumentLabel({
    id: hosted.id,
    number: hostedNumber,
    task_key: task.key,
    task_record_id: task.record_id,
    role,
    title: input.title,
    body: input.body ?? '',
    version: hosted.version,
    created_at: hosted.created_at,
    updated_at: hosted.updated_at,
  })
  const applied = applyHostedWriteLocally(
    `${document.label} was created in the hosted record; its local copy will arrive on the next record pull`,
    () =>
      writeTransaction((conn) => {
        if (role) demoteOtherTaskDocumentRoleHolders(conn, task.record_id, role, hosted.id)
        conn
          .query(
            `INSERT INTO task_document (record_id,task_key,task_record_id,number,role,title,body,version,created_at,updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            hosted.id,
            task.key,
            task.record_id,
            hostedNumber,
            role,
            input.title,
            input.body ?? '',
            hosted.version,
            hosted.created_at,
            hosted.updated_at,
          )
        conn
          .query(
            `UPDATE task SET next_document_number=MAX(next_document_number,?) WHERE record_id=?`,
          )
          .run(hostedNumber + 1, task.record_id)
      }),
  )
  return applied ? getLocalTaskDocument(hosted.id) : document
}

export async function createTaskDocument(
  input: CreateDocumentInput,
  scope: TaskScope,
  options: { hosted?: HostedTaskWriteOptions } = {},
): Promise<TaskDocument> {
  const upper = input.task.toUpperCase()
  const task = taskByRecordId<DocumentTask>(taskRecordId(upper, scope))
  if (task.source !== 'local') throw new Error(`task ${upper} is not local`)
  const mode = taskWriteMode(task.project, options.hosted)
  const role = documentRole(input.role)
  const passed = assertNewDocumentShape(task.key, input, role)
  if (role === 'requirements') {
    const scoped = { project: task.project, recordId: task.record_id }
    const description =
      mode === 'local-authoritative'
        ? task.body
        : await hostedTaskDescription(task.key, scoped, options.hosted)
    passed.push(...assertNewRequirementsPlace(task.key, role, description))
  }
  if (input.title.trim() === FILED_ISSUE_REPORT_TITLE) await assertFiledReportText(input.body ?? '')
  return mode === 'local-authoritative'
    ? createLocalTaskDocument(task, input)
    : createHostedTaskDocument(task, input, options.hosted, passed)
}

function requiredVersion(expectedVersion: string | undefined): string {
  if (!expectedVersion)
    throw new Error(`a document update requires --version from \`${PLATFORM_SLUG} task doc show\``)
  return expectedVersion
}

/** The replacing author's name, or null when this machine cannot say who it is. */
async function replacingAuthor(): Promise<string | null> {
  try {
    return (await machineAttribution()).actorName
  } catch {
    return null
  }
}

function applyHostedDocumentUpdateLocally(document: TaskDocument): boolean {
  let updated = false
  const applied = applyHostedWriteLocally(
    `${document.label} was updated in the hosted record; its local copy will arrive on the next record pull`,
    () =>
      writeTransaction((conn) => {
        const present = conn
          .query<{ found: number }, [string]>(`SELECT 1 found FROM task_document WHERE record_id=?`)
          .get(document.id)
        if (!present) return
        if (document.role)
          demoteOtherTaskDocumentRoleHolders(
            conn,
            document.task_record_id,
            document.role,
            document.id,
          )
        const result = conn
          .query(
            `UPDATE task_document
                SET role = ?, title = ?, body = ?, version = ?, updated_at = ?
              WHERE record_id = ?`,
          )
          .run(
            document.role,
            document.title,
            document.body,
            document.version,
            document.updated_at,
            document.id,
          )
        updated = result.changes === 1
      }),
  )
  return applied && updated
}

type DocumentChanges = {
  title?: string
  body?: string
  role?: string | null
  expectedVersion?: string
}

async function updateHostedTaskDocument(
  current: TaskDocument,
  project: string,
  changes: DocumentChanges,
  passedRefusals: readonly string[],
  hosted?: HostedTaskWriteOptions,
): Promise<TaskDocument> {
  const id = current.id
  const expectedVersion = requiredVersion(changes.expectedVersion)
  const at = nowIso()
  const role = changes.role === undefined ? current.role : documentRole(changes.role)
  const writeOptions = hostedTaskChangeSendOptions(current.task_key, project, hosted)
  if (changes.role !== undefined && role)
    await assertHostedRoleAvailable(current.task_key, role, writeOptions, id)
  const row: PushedDocument = {
    id,
    number: current.number,
    task_key: current.task_key,
    task_id: current.task_record_id,
    project_name: project,
    projectId: undefined,
    role,
    title: changes.title ?? current.title,
    body: changes.body ?? current.body,
    version: documentVersion(),
    created_at: current.created_at,
    updated_at: at,
    deleted_at: null,
  }
  const change: HostedPushChange = {
    table: HOSTED_DOCUMENT_TABLE,
    id,
    op: 'upsert',
    row,
    fields: taskDocumentFields(changes),
    expected_revision: expectedVersion,
    ...passedRefusalsField(passedRefusals),
  }
  await sendHostedChanges('the record', [[change]], writeOptions)
  const document = withDocumentLabel({
    ...row,
    task_record_id: current.task_record_id,
    role: documentRole(row.role),
    number: current.number,
  })
  const applied = applyHostedDocumentUpdateLocally(document)
  return applied ? getLocalTaskDocument(id) : document
}

export async function updateTaskDocument(
  value: string,
  changes: DocumentChanges,
  options: {
    hosted?: HostedTaskWriteOptions
    scope?: TaskScope
    author?: () => Promise<string | null>
  } = {},
): Promise<TaskDocument> {
  const hostedContext = await resolveHostedTaskDocument(value, options.scope, options.hosted)
  const before = hostedContext?.document ?? getLocalTaskDocument(value, options.scope)
  const passedRefusals = [
    ...assertChangedDocumentShape(before, changes),
    ...assertChangedRequirementsPlace(
      before,
      changes,
      hostedContext
        ? hostedContext.description
        : taskByRecordId<DocumentTask>(before.task_record_id).body,
    ),
  ]
  if (
    changes.body !== undefined &&
    (changes.title ?? before.title).trim() === FILED_ISSUE_REPORT_TITLE
  )
    await assertFiledReportText(changes.body, before.body)
  if (hostedContext)
    return updateHostedTaskDocument(
      hostedContext.document,
      hostedContext.project,
      changes,
      passedRefusals,
      options.hosted,
    )
  const current = getLocalTaskDocument(value, options.scope),
    id = current.id
  const task = taskByRecordId<DocumentTask>(current.task_record_id)
  if (task.source !== 'local') throw new Error(`task ${current.task_key} is not local`)
  // Refuses a write the project's mode forbids.
  void taskWriteMode(task.project, options.hosted)
  const expectedVersion = requiredVersion(changes.expectedVersion)
  const author = await (options.author ?? replacingAuthor)()
  writeLocalDocumentUpdate(current, changes, expectedVersion, author)
  return getLocalTaskDocument(id)
}

/** One transaction: the version check, the kept previous values and the write. */
function writeLocalDocumentUpdate(
  { id, label }: Pick<TaskDocument, 'id' | 'label'>,
  changes: DocumentChanges,
  expectedVersion: string,
  author: string | null,
) {
  const at = nowIso()
  writeTransaction((conn) => {
    const row = conn
      .query<Omit<TaskDocument, 'label'>, [string]>(
        `SELECT record_id AS id, number, task_key, task_record_id, role, title, body, version, created_at, updated_at
           FROM task_document WHERE record_id = ?`,
      )
      .get(id)
    if (!row) throw new Error(`no task document ${id}`)
    if (row.version !== expectedVersion)
      throw new Error(
        `${label} changed since version ${expectedVersion}; current version is ${row.version}; read it with \`${PLATFORM_SLUG} task doc show ${label}\``,
      )
    const next = {
      role: changes.role === undefined ? row.role : documentRole(changes.role),
      title: changes.title ?? row.title,
      body: changes.body ?? row.body,
    }
    if (changes.role !== undefined && next.role)
      assertLocalRoleAvailable(conn, row.task_record_id, row.task_key, next.role, id)
    if (keepsPreviousVersion(row, next)) keepLocalPreviousVersion(conn, row, { author, at })
    conn
      .query(
        `UPDATE task_document SET title = ?, role = ?, body = ?, version = ?, updated_at = ?
          WHERE record_id = ?`,
      )
      .run(next.title, next.role, next.body, documentVersion(), at, id)
  })
}

export async function deleteTaskDocument(
  value: string,
  options: { hosted?: HostedTaskWriteOptions; scope?: TaskScope } = {},
): Promise<TaskDocument> {
  const hostedContext = await resolveHostedTaskDocument(value, options.scope, options.hosted)
  if (hostedContext) {
    const removed = hostedContext.document
    const writeOptions = hostedTaskChangeSendOptions(
      removed.task_key,
      hostedContext.project,
      options.hosted,
    )
    await sendHostedChanges(
      'the record',
      [
        [
          {
            table: HOSTED_DOCUMENT_TABLE,
            id: removed.id,
            op: 'delete',
            expected_revision: removed.version,
          },
        ],
      ],
      writeOptions,
    )
    applyHostedWriteLocally(
      `${removed.label} was deleted in the hosted record; its local copy will disappear on the next record pull`,
      () =>
        writeTransaction((conn) =>
          conn.query(`DELETE FROM task_document WHERE record_id=?`).run(removed.id),
        ),
    )
    return removed
  }
  const removed = getLocalTaskDocument(value, options.scope)
  const id = removed.id
  const task = taskByRecordId<DocumentTask>(removed.task_record_id)
  if (task.source !== 'local') throw new Error(`task ${removed.task_key} is not local`)
  // Refuses a write the project's mode forbids.
  void taskWriteMode(task.project, options.hosted)
  return writeTransaction((conn) => {
    const row = conn
      .query<Omit<TaskDocument, 'label'>, [string]>(
        `SELECT record_id AS id, number, task_key, task_record_id, role, title, body, version, created_at, updated_at
           FROM task_document WHERE record_id = ?`,
      )
      .get(id)
    if (!row) throw new Error(`no task document ${id}`)
    conn.query(`DELETE FROM task_document WHERE record_id = ?`).run(id)
    return withDocumentLabel(row)
  })
}
