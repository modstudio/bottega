import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE } from '../../shared/hosted-hub-tables.ts'
import { newRecordId } from '../../shared/record/schema.ts'
import { db } from './db.ts'
import { HostedRowDataError } from './hosted-change-family.ts'
import type { HostedAcknowledgement, HostedNote } from './hosted-notes.ts'
import { noteIdentityByNumber } from './identity/identity.ts'
import { persistInstallBinding } from './install-binding.ts'
import {
  hostedGetNote,
  hostedNoteChanges,
  isMissingHostedNote,
  type NoteReadOptions,
} from './note-client.ts'
import { adoptPendingHostedRow } from './outbox.ts'
import { projectRecordIdFor } from './project-record-id.ts'
import { taskRecordIdFor } from './task-identity.ts'
export function applyHostedNote(conn: Database, row: HostedNote) {
  persistInstallBinding(conn)
  if (row.deleted_at) {
    conn.query('DELETE FROM note WHERE record_id=?').run(row.id)
    return
  }
  const holder = noteIdentityByNumber(conn, row.project, row.number)
  if (holder && holder !== row.id)
    throw new HostedRowDataError(
      `note ${row.project}#${row.number} belongs to UUID ${holder}, not incoming UUID ${row.id}; run \`${PLATFORM_SLUG} note list\``,
    )
  const promotedTaskRecordId = row.promoted_task
    ? taskRecordIdFor(conn, row.promoted_task, row.project)
    : null
  conn
    .query(`INSERT INTO note(record_id,number,project,project_record_id,text,area,anchors,sightings,created_at,last_seen_at,stale_at,stale_reason,promoted_task,promoted_task_record_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(record_id) DO UPDATE SET
    number=excluded.number,project=excluded.project,
    project_record_id=COALESCE(excluded.project_record_id,note.project_record_id),text=excluded.text,area=excluded.area,anchors=excluded.anchors,
    sightings=excluded.sightings,created_at=excluded.created_at,last_seen_at=excluded.last_seen_at,
    stale_at=excluded.stale_at,stale_reason=excluded.stale_reason,promoted_task=excluded.promoted_task,
    promoted_task_record_id=excluded.promoted_task_record_id`)
    .run(
      row.id,
      row.number,
      row.project,
      row.projectId ?? projectRecordIdFor(row.project),
      row.text,
      row.area,
      row.anchors,
      row.sightings,
      row.created_at,
      row.last_seen_at,
      row.stale_at,
      row.stale_reason,
      row.promoted_task,
      promotedTaskRecordId,
    )
  conn
    .query(`INSERT INTO note_counter(record_id,project,project_record_id,next) VALUES (?,?,?,?)
      ON CONFLICT(project) DO UPDATE SET next=MAX(note_counter.next,excluded.next),
      project_record_id=COALESCE(excluded.project_record_id,note_counter.project_record_id)`)
    .run(
      newRecordId(),
      row.project,
      row.projectId ?? projectRecordIdFor(row.project),
      row.number + 1,
    )
}
export function applyHostedAcknowledgement(conn: Database, row: HostedAcknowledgement) {
  if (row.deleted_at) {
    conn.query('DELETE FROM note_acknowledgement WHERE record_id=?').run(row.id)
    return
  }
  if (!conn.query('SELECT 1 FROM note WHERE record_id=?').get(row.note_id)) return
  const local = conn
    .query<
      {
        record_id: string
        acknowledged_at: string
        sightings: number
      },
      [string, string]
    >(
      `SELECT record_id,acknowledged_at,sightings FROM note_acknowledgement
       WHERE note_record_id=? AND session_id=?`,
    )
    .get(row.note_id, row.session_id)
  if (local && local.record_id !== row.id) {
    const pending = conn
      .query<{ id: string }, [string, string]>(
        `SELECT id FROM hosted_outbox WHERE table_name=? AND row_id=?`,
      )
      .get(HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE, local.record_id)
    adoptPendingHostedRow(conn, HOSTED_NOTE_ACKNOWLEDGEMENT_TABLE, local.record_id, row.id)
    conn
      .query(`UPDATE note_acknowledgement SET record_id=? WHERE record_id=?`)
      .run(row.id, local.record_id)
    if (pending) return
  }
  conn
    .query(`INSERT INTO note_acknowledgement(record_id,note_record_id,session_id,acknowledged_at,sightings)
    VALUES (?,?,?,?,?) ON CONFLICT(note_record_id,session_id) DO UPDATE SET record_id=excluded.record_id,
    acknowledged_at=excluded.acknowledged_at,sightings=excluded.sightings`)
    .run(row.id, row.note_id, row.session_id, row.acknowledged_at, row.sightings)
}
export function applyHostedNoteRows(
  conn: Database,
  changes: Pick<
    Awaited<ReturnType<typeof hostedNoteChanges>>,
    'notes' | 'acknowledgements' | 'projectCounters'
  >,
) {
  changes.notes.forEach((row) => {
    applyHostedNote(conn, row)
  })
  changes.acknowledgements.forEach((row) => {
    applyHostedAcknowledgement(conn, row)
  })
  changes.projectCounters.forEach((counter) => {
    conn
      .query(`INSERT INTO note_counter(record_id,project,project_record_id,next) VALUES (?,?,?,?)
        ON CONFLICT(project) DO UPDATE SET next=MAX(note_counter.next,excluded.next),
        project_record_id=COALESCE(excluded.project_record_id,note_counter.project_record_id)`)
      .run(newRecordId(), counter.project, projectRecordIdFor(counter.project), counter.next)
  })
}

type NoteParentChange = { id: string; deleted: boolean }
type NoteParentBatchState = 'live' | 'deleted'

export async function completeAcknowledgementNotes(
  noteChanges: readonly NoteParentChange[],
  acknowledgements: readonly HostedAcknowledgement[],
  options: NoteReadOptions,
  skipMissingParents = false,
) {
  const finalNoteChanges = new Map<string, NoteParentBatchState>(
    noteChanges.map((note) => [note.id, note.deleted ? 'deleted' : 'live']),
  )
  const completed = new Set<string>()
  const fetched: HostedNote[] = []
  for (const acknowledgement of acknowledgements) {
    if (acknowledgement.deleted_at) continue
    if (completed.has(acknowledgement.note_id)) continue
    const batchState = finalNoteChanges.get(acknowledgement.note_id)
    if (batchState !== undefined) continue
    if (db().query('SELECT 1 FROM note WHERE record_id=?').get(acknowledgement.note_id)) continue
    try {
      fetched.unshift(await hostedGetNote(acknowledgement.note_id, options))
    } catch (cause) {
      if (!skipMissingParents || !isMissingHostedNote(cause)) throw cause
      continue
    }
    completed.add(acknowledgement.note_id)
  }
  return fetched
}

export async function hostedNotePullRows(cursor: string | null, options: NoteReadOptions) {
  const changes = await hostedNoteChanges(cursor, options)
  changes.notes.unshift(
    ...(await completeAcknowledgementNotes(
      changes.notes.map((note) => ({ id: note.id, deleted: Boolean(note.deleted_at) })),
      changes.acknowledgements,
      options,
      true,
    )),
  )
  return changes
}
