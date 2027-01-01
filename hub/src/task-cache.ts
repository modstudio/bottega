import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import {
  HOSTED_COMMENT_TABLE,
  HOSTED_DOCUMENT_TABLE,
  HOSTED_STATUS_EVENT_TABLE,
} from '../../shared/hosted-hub-tables.ts'
import { TASK_SOURCES, type TaskSource } from '../../shared/task-source.ts'
import { applyHostedRow, HostedRowDataError } from './hosted-change-family.ts'
import { otherTaskDocumentIdentityByNumber } from './identity/identity.ts'
import { persistInstallBinding } from './install-binding.ts'
import { adoptPendingHostedRow } from './outbox.ts'
import {
  HOSTED_MACHINE_TABLES,
  pendingHostedEdit,
  reconcilePulledRow,
} from './pending-hosted-edit.ts'
import { projectRecordIdFor } from './project-record-id.ts'
import { isSameStatusEvent, statusEventIdentity } from './status-event-identity.ts'
import { persistTaskAdoptionsOn, taskAdoptionCollisionOn } from './task-adoption.ts'
import type { hostedTaskChanges } from './task-client.ts'
import { demoteOtherTaskDocumentRoleHolders } from './task-document-demotion.ts'
import { formatTaskDocumentLabel } from './task-document-label.ts'
import { hostedTaskRow } from './task-hosted-record.ts'
import { taskIdentityDecision } from './task-identity.ts'

type HostedChanges = Awaited<ReturnType<typeof hostedTaskChanges>>
type HostedChangeRow =
  | HostedChanges['tasks'][number]
  | HostedChanges['comments'][number]
  | HostedChanges['documents'][number]
  | HostedChanges['statusEvents'][number]

type HostedTaskChild = Exclude<HostedChangeRow, HostedChanges['tasks'][number]>

export function cacheCreatedHostedTask(conn: Database, row: HostedChanges['tasks'][number]): void {
  const task = hostedTaskRow(row)
  conn
    .query(`INSERT INTO task
    (record_id,key,project,project_record_id,title,status,status_category,parent_key,parent_record_id,body,assignee,opened_at,closed_at,
     updated_at,source,first_seen,last_seen,next_document_number,retired_reason)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(project,key) DO UPDATE SET record_id=excluded.record_id,
      project_record_id=COALESCE(excluded.project_record_id,task.project_record_id),
      title=excluded.title,status=excluded.status,status_category=excluded.status_category,
      parent_key=excluded.parent_key,parent_record_id=excluded.parent_record_id,
      body=excluded.body,assignee=excluded.assignee,
      opened_at=excluded.opened_at,closed_at=excluded.closed_at,updated_at=excluded.updated_at,
      source=excluded.source,first_seen=excluded.first_seen,last_seen=excluded.last_seen,
      next_document_number=MAX(task.next_document_number,excluded.next_document_number),
      retired_reason=excluded.retired_reason`)
    .run(
      task.record_id,
      task.key,
      task.project,
      task.project_record_id ?? null,
      task.title,
      task.status,
      task.status_category,
      task.parent_key,
      task.parent_record_id,
      task.body,
      task.assignee,
      task.opened_at,
      task.closed_at,
      task.updated_at,
      task.source,
      task.first_seen,
      task.last_seen,
      task.next_document_number,
      task.retired_reason ?? null,
    )
  persistInstallBinding(conn)
}

function cachedTaskRecordId(conn: Database, recordId: string | null | undefined) {
  if (!recordId) return null
  return (
    conn
      .query<{ record_id: string }, [string]>('SELECT record_id FROM task WHERE record_id=?')
      .get(recordId)?.record_id ?? null
  )
}

export function childTaskRecordId(conn: Database, row: { task_id?: string | null }) {
  return cachedTaskRecordId(conn, row.task_id)
}

function parentTaskRecordId(
  conn: Database,
  row: { parent_id?: string | null; parent_key: string | null; project: string },
) {
  const parent = cachedTaskRecordId(conn, row.parent_id)
  if (parent) return parent
  return row.parent_key ? resolveParentRecordId(conn, row.parent_key, row.project).recordId : null
}

export type ParentRecordIdResolution = {
  recordId: string | null
  ambiguous: boolean
}

/** Resolve a reported parent through canonical task identity without hiding ambiguity. */
export function resolveParentRecordId(
  conn: Database,
  parentKey: string,
  project: string,
): ParentRecordIdResolution {
  const decision = taskIdentityDecision(conn, parentKey, project)
  if ('one' in decision) return { recordId: decision.one, ambiguous: false }
  if ('several' in decision) return { recordId: null, ambiguous: true }
  return { recordId: null, ambiguous: false }
}

/** Reconcile children for one parent key through canonical task identity. */
export function reconcileParentRecordId(
  conn: Database,
  parentKey: string,
  project: string,
): ParentRecordIdResolution {
  const resolution = resolveParentRecordId(conn, parentKey, project)
  if (resolution.recordId)
    conn
      .query(
        `UPDATE task SET parent_record_id=?
         WHERE parent_key=? AND project=? AND parent_record_id IS NULL`,
      )
      .run(resolution.recordId, parentKey, project)
  return resolution
}

export function reconcileParentRecordIds(conn: Database) {
  const unresolved = conn
    .query<{ parent_key: string; project: string }, []>(
      `SELECT DISTINCT parent_key,project FROM task
       WHERE parent_key IS NOT NULL AND parent_record_id IS NULL`,
    )
    .all()
  for (const { parent_key, project } of unresolved)
    reconcileParentRecordId(conn, parent_key, project)
}

function requireChildTaskRecordId(conn: Database, kind: string, row: HostedTaskChild) {
  const taskRecordId = childTaskRecordId(conn, row)
  if (!taskRecordId)
    throw new HostedRowDataError(
      `live task ${kind} ${row.id} for task ${row.task_id ?? row.task_key} has no parent record id; retry with \`${PLATFORM_SLUG} record pull --only tasks\``,
    )
  return taskRecordId
}

function deleteHostedTask(conn: Database, row: HostedChanges['tasks'][number]) {
  const stored = conn
    .query<{ project: string; project_record_id: string | null }, [string]>(
      `SELECT project,project_record_id FROM task WHERE record_id=?`,
    )
    .get(row.id)
  const project = stored?.project ?? row.project
  const projectRecordId = stored?.project_record_id ?? row.projectId ?? projectRecordIdFor(project)
  conn
    .query(
      `UPDATE interval SET project=?,project_record_id=?
       WHERE task_record_id=? AND project_record_id IS NULL`,
    )
    .run(project, projectRecordId, row.id)
  conn.query(`DELETE FROM task WHERE record_id=?`).run(row.id)
}

function adoptPulledTaskId(conn: Database, row: HostedChanges['tasks'][number]): void {
  const local = conn
    .query<{ record_id: string }, [string, string]>(
      'SELECT record_id FROM task WHERE project=? AND key=?',
    )
    .get(row.project, row.key)
  if (!local || local.record_id === row.id) return

  const adoption = { table: 'task' as const, project: row.project, key: row.key, id: row.id }
  const remedy = `inspect with \`${PLATFORM_SLUG} record collector-legs --quarantined\``
  const holder = taskAdoptionCollisionOn(conn, adoption)
  if (holder)
    throw new HostedRowDataError(
      `cannot adopt ${row.project} ${row.key} (${local.record_id}): hosted id ${row.id} already belongs to ${holder.project} ${holder.key}; ${remedy}`,
    )
  if (pendingHostedEdit(conn, 'hub_task', local.record_id))
    throw new HostedRowDataError(
      `cannot adopt hosted id ${row.id} for ${row.project} ${row.key} (${local.record_id}) with unsent edits; retry with \`${PLATFORM_SLUG} record sync\``,
    )
  persistTaskAdoptionsOn(conn, [adoption])
}

export function applyHostedTask(conn: Database, row: HostedChanges['tasks'][number]) {
  persistInstallBinding(conn)
  if (typeof row.source === 'string' && !TASK_SOURCES.includes(row.source as TaskSource)) {
    deleteHostedTask(conn, row)
    return false
  }
  if (row.deleted_at) {
    deleteHostedTask(conn, row)
    return true
  }
  adoptPulledTaskId(conn, row)
  const parentRecordId = parentTaskRecordId(conn, row)
  conn
    .query(
      `INSERT INTO task
      (record_id,key,project,project_record_id,title,status,status_category,parent_key,parent_record_id,body,assignee,opened_at,
       closed_at,updated_at,source,first_seen,last_seen,next_document_number,retired_reason)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(record_id) DO UPDATE SET
      key=excluded.key,project=excluded.project,
      project_record_id=COALESCE(excluded.project_record_id,task.project_record_id),title=excluded.title,
      status=excluded.status,status_category=excluded.status_category,parent_key=excluded.parent_key,
      parent_record_id=excluded.parent_record_id,
      body=excluded.body,assignee=excluded.assignee,opened_at=excluded.opened_at,
      closed_at=excluded.closed_at,updated_at=excluded.updated_at,source=excluded.source,
      first_seen=excluded.first_seen,last_seen=excluded.last_seen,
      next_document_number=MAX(task.next_document_number,excluded.next_document_number),
      retired_reason=excluded.retired_reason`,
    )
    .run(
      row.id,
      row.key,
      row.project,
      row.projectId ?? projectRecordIdFor(row.project),
      row.title,
      row.status,
      row.status_category,
      row.parent_key,
      parentRecordId,
      row.body,
      row.assignee,
      row.opened_at,
      row.closed_at,
      row.updated_at,
      row.source,
      row.first_seen,
      row.last_seen,
      row.next_document_number,
      row.retired_reason ?? null,
    )
  return true
}

export function applyHostedTaskComment(conn: Database, row: HostedChanges['comments'][number]) {
  const taskRecordId = requireChildTaskRecordId(conn, 'comment', row)
  const updated = conn
    .query(
      `UPDATE task_comment SET task_key=?,task_record_id=?,body=?,created_at=?,updated_at=?,deleted_at=?,
       actor_user_id=COALESCE(?,actor_user_id),actor_name=COALESCE(?,actor_name),
       agent=COALESCE(?,agent),run_id=COALESCE(?,run_id) WHERE record_id=?`,
    )
    .run(
      row.task_key,
      taskRecordId,
      row.body,
      row.created_at,
      row.updated_at,
      row.deleted_at,
      row.actor_user_id ?? null,
      row.actor_name ?? null,
      row.agent ?? null,
      row.run_id ?? null,
      row.id,
    )
  if (!updated.changes)
    conn
      .query(
        `INSERT INTO task_comment (record_id,task_key,task_record_id,body,created_at,updated_at,deleted_at,
         actor_user_id,actor_name,agent,run_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        row.id,
        row.task_key,
        taskRecordId,
        row.body,
        row.created_at,
        row.updated_at,
        row.deleted_at,
        row.actor_user_id ?? null,
        row.actor_name ?? null,
        row.agent ?? null,
        row.run_id ?? null,
      )
}

function applyDocument(conn: Database, row: HostedChanges['documents'][number]) {
  if (row.deleted_at) {
    conn.query(`DELETE FROM task_document WHERE record_id=?`).run(row.id)
    return
  }
  const taskRecordId = requireChildTaskRecordId(conn, 'document', row)
  if (row.number === null)
    throw new HostedRowDataError(
      `live task document ${row.id} for task ${row.task_key} has no number`,
    )
  const collision = otherTaskDocumentIdentityByNumber(conn, taskRecordId, row.number, row.id)
  if (collision) {
    throw new HostedRowDataError(
      `task document number collision: ${formatTaskDocumentLabel(row.task_key, row.number)} belongs to UUID ${collision}, not incoming UUID ${row.id}; run \`${PLATFORM_SLUG} task doc list ${row.task_key}\``,
    )
  }
  if (row.role !== null) {
    demoteOtherTaskDocumentRoleHolders(conn, taskRecordId, row.role, row.id)
  }
  conn
    .query(
      `INSERT INTO task_document
          (record_id,task_key,task_record_id,number,role,title,body,version,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(record_id) DO UPDATE SET
          task_key=excluded.task_key,task_record_id=excluded.task_record_id,number=excluded.number,
          role=excluded.role,title=excluded.title,body=excluded.body,version=excluded.version,
          created_at=excluded.created_at,updated_at=excluded.updated_at`,
    )
    .run(
      row.id,
      row.task_key,
      taskRecordId,
      row.number,
      row.role,
      row.title,
      row.body,
      row.version,
      row.created_at,
      row.updated_at,
    )
  conn
    .query(`UPDATE task SET next_document_number=MAX(next_document_number,?) WHERE record_id=?`)
    .run(row.number + 1, taskRecordId)
}

type StatusEventMatchRow = {
  record_id: string
  task_record_id: string | null
  task_key: string
  to_status: string
  at: string
}

function matchingStatusEvent(
  conn: Database,
  row: HostedChanges['statusEvents'][number],
  taskRecordId: string,
): { record_id: string } | null {
  const candidates = conn
    .query<StatusEventMatchRow, [string, string]>(
      `SELECT record_id,task_record_id,task_key,to_status,at FROM task_status_event
       WHERE record_id<>? AND task_record_id=?`,
    )
    .all(row.id, taskRecordId)
  return (
    candidates.find((candidate) =>
      isSameStatusEvent(
        statusEventIdentity(taskRecordId, row.to_status, row.at),
        statusEventIdentity(candidate.task_record_id, candidate.to_status, candidate.at),
      ),
    ) ?? null
  )
}

function writeStatusEvent(
  conn: Database,
  row: HostedChanges['statusEvents'][number],
  taskRecordId: string,
) {
  const updated = conn
    .query(
      `UPDATE task_status_event SET task_key=?,task_record_id=COALESCE(?,task_record_id),at=?,from_status=?,to_status=?,
       actor_user_id=COALESCE(?,actor_user_id),actor_name=COALESCE(?,actor_name),
       agent=COALESCE(?,agent),run_id=COALESCE(?,run_id) WHERE record_id=?`,
    )
    .run(
      row.task_key,
      taskRecordId,
      row.at,
      row.from_status,
      row.to_status,
      row.actor_user_id ?? null,
      row.actor_name ?? null,
      row.agent ?? null,
      row.run_id ?? null,
      row.id,
    )
  if (!updated.changes)
    conn
      .query(
        `INSERT INTO task_status_event (record_id,task_key,task_record_id,at,from_status,to_status,
         actor_user_id,actor_name,agent,run_id) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        row.id,
        row.task_key,
        taskRecordId,
        row.at,
        row.from_status,
        row.to_status,
        row.actor_user_id ?? null,
        row.actor_name ?? null,
        row.agent ?? null,
        row.run_id ?? null,
      )
}

function retargetStatusEvent(
  conn: Database,
  fromId: string,
  toId: string,
  hostedRowExists: boolean,
) {
  adoptPendingHostedRow(conn, HOSTED_STATUS_EVENT_TABLE, fromId, toId)
  if (hostedRowExists) conn.query(`DELETE FROM task_status_event WHERE record_id=?`).run(fromId)
  else conn.query(`UPDATE task_status_event SET record_id=? WHERE record_id=?`).run(toId, fromId)
}

function applyStatusEvent(conn: Database, row: HostedChanges['statusEvents'][number]) {
  if (row.deleted_at) {
    conn.query(`DELETE FROM task_status_event WHERE record_id=?`).run(row.id)
    return
  }
  const taskRecordId = requireChildTaskRecordId(conn, 'status event', row)
  const existing = conn
    .query<{ record_id: string }, [string]>(
      `SELECT record_id FROM task_status_event WHERE record_id=?`,
    )
    .get(row.id)
  const match = matchingStatusEvent(conn, row, taskRecordId)
  if (match) retargetStatusEvent(conn, match.record_id, row.id, Boolean(existing))
  writeStatusEvent(conn, row, taskRecordId)
}

export function applyHostedTaskRows(
  conn: Database,
  changes: HostedChanges,
  failureLabel = 'hosted task change',
) {
  let unsupportedSources = 0
  changes.tasks.forEach((row) => {
    applySnapshotRow(conn, failureLabel, 'hub_task', row.id, row, (taskConn, taskRow) => {
      if (!applyHostedTask(taskConn, taskRow)) unsupportedSources += 1
    })
  })
  if (unsupportedSources)
    console.error(
      `hub: skipped ${unsupportedSources} hosted task ${unsupportedSources === 1 ? 'row' : 'rows'} with a source this store no longer accepts; run \`${PLATFORM_SLUG} record migrate\``,
    )
  reconcileParentRecordIds(conn)
  changes.comments.forEach((row) => {
    applySnapshotRow(conn, failureLabel, HOSTED_COMMENT_TABLE, row.id, row, applyHostedTaskComment)
  })
  changes.documents.forEach((row) => {
    applySnapshotRow(conn, failureLabel, HOSTED_DOCUMENT_TABLE, row.id, row, applyDocument)
  })
  changes.statusEvents.forEach((row) => {
    applySnapshotRow(conn, failureLabel, HOSTED_STATUS_EVENT_TABLE, row.id, row, applyStatusEvent)
  })
}

function applySnapshotRow(
  conn: Database,
  failureLabel: string,
  table: HostedTaskChangeTable,
  id: string,
  row: HostedChangeRow,
  apply: (conn: Database, row: never) => void,
) {
  return applyHostedRow(failureLabel, table, id, () =>
    reconcilePulledRow(conn, {
      table,
      id,
      operation: row.deleted_at ? 'delete' : 'upsert',
      current: () => hostedChangeMachineRow(conn, table, id),
      apply: () => apply(conn, row as never),
      remove: () => deleteHostedChangeRow(conn, table, id),
    }),
  )
}

const hostedTaskChangeTables = {
  hub_task: { machine: HOSTED_MACHINE_TABLES.hub_task, apply: applyHostedTask },
  hub_task_comment: {
    machine: HOSTED_MACHINE_TABLES.hub_task_comment,
    apply: applyHostedTaskComment,
  },
  hub_task_document: {
    machine: HOSTED_MACHINE_TABLES.hub_task_document,
    apply: applyDocument,
  },
  hub_task_status_event: {
    machine: HOSTED_MACHINE_TABLES.hub_task_status_event,
    apply: applyStatusEvent,
  },
} as const

export type HostedTaskChangeTable = keyof typeof hostedTaskChangeTables

export function applyHostedTaskSnapshotRow(
  conn: Database,
  table: HostedTaskChangeTable,
  row: HostedChangeRow,
): boolean {
  return (
    applySnapshotRow(
      conn,
      'hosted task change',
      table,
      row.id,
      row,
      hostedTaskChangeTables[table].apply as (conn: Database, row: never) => void,
    ).kind !== 'skipped'
  )
}

export const HOSTED_TASK_CHANGE_TABLE_QUERY = (
  Object.keys(hostedTaskChangeTables) as HostedTaskChangeTable[]
).join(',')

export function isHostedTaskChangeTable(table: string): table is HostedTaskChangeTable {
  return Object.hasOwn(hostedTaskChangeTables, table)
}

export function isHostedTaskChildTable(
  table: string,
): table is Exclude<HostedTaskChangeTable, 'hub_task'> {
  return isHostedTaskChangeTable(table) && table !== 'hub_task'
}

export function applyHostedChangeUpsert(
  conn: Database,
  table: HostedTaskChangeTable,
  row: HostedChangeRow,
) {
  const apply = hostedTaskChangeTables[table].apply as (
    connection: Database,
    record: HostedChangeRow,
  ) => void
  apply(conn, row)
}

export function deleteHostedChangeRow(conn: Database, table: HostedTaskChangeTable, id: string) {
  conn.query(`DELETE FROM ${hostedTaskChangeTables[table].machine} WHERE record_id=?`).run(id)
}

export function hostedChangeMachineRow(
  conn: Database,
  table: HostedTaskChangeTable,
  id: string,
): Record<string, unknown> | null {
  return (
    conn
      .query<Record<string, unknown>, [string]>(
        `SELECT * FROM ${hostedTaskChangeTables[table].machine} WHERE record_id=?`,
      )
      .get(id) ?? null
  )
}

export function hostedChangeRowProject(
  conn: Database,
  table: HostedTaskChangeTable,
  id: string,
): string | null {
  if (table === 'hub_task')
    return (
      conn
        .query<{ project: string }, [string]>(`SELECT project FROM task WHERE record_id=?`)
        .get(id)?.project ?? null
    )
  const child = conn
    .query<{ task_record_id: string | null }, [string]>(
      `SELECT task_record_id FROM ${hostedTaskChangeTables[table].machine} WHERE record_id=?`,
    )
    .get(id)
  if (!child?.task_record_id) return null
  return (
    conn
      .query<{ project: string }, [string]>(`SELECT project FROM task WHERE record_id=?`)
      .get(child.task_record_id)?.project ?? null
  )
}
