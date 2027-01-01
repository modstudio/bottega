import type { Database } from 'bun:sqlite'
import { HOSTED_TASK_TABLE } from '../../shared/hosted-hub-tables.ts'
import { db } from './db.ts'
import type { MirrorAdoption } from './hosted-tasks.ts'
import { trackerTaskRecordId } from './ingest/tracker-row-plan.ts'

const COLLISION_COUNT_KEY = 'task.adoption_collisions'

export function taskAdoptionCollisionOn(
  transaction: Database,
  adoption: Extract<MirrorAdoption, { table: 'task' }>,
): { project: string; key: string } | null {
  const existing = transaction
    .query<{ project: string; key: string }, [string]>(
      `SELECT project,key FROM task WHERE record_id=?`,
    )
    .get(adoption.id)
  return existing && (existing.project !== adoption.project || existing.key !== adoption.key)
    ? existing
    : null
}

export function persistTaskAdoptionsOn(
  transaction: Database,
  adoptions: readonly Extract<MirrorAdoption, { table: 'task' }>[],
): number {
  let collisions = 0
  const update = transaction.query(`UPDATE task SET record_id=? WHERE project=? AND key=?`)
  for (const adoption of adoptions) {
    const existing = taskAdoptionCollisionOn(transaction, adoption)
    if (existing) {
      collisions++
      console.error(
        `hub: task adoption skipped: hosted id ${adoption.id} for ${adoption.project} ${adoption.key} ` +
          `already belongs locally to ${existing.project} ${existing.key}`,
      )
      continue
    }
    update.run(adoption.id, adoption.project, adoption.key)
  }
  if (collisions)
    transaction
      .query(
        `INSERT INTO setting(key,value) VALUES (?,?)
           ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+excluded.value`,
      )
      .run(COLLISION_COUNT_KEY, collisions)
  return collisions
}

export function taskAdoptionCollisionCount(conn: Database = db()): number {
  const value = conn
    .query<{ value: string }, [string]>(`SELECT value FROM setting WHERE key=?`)
    .get(COLLISION_COUNT_KEY)?.value
  return Number(value ?? 0)
}

export type TaskKeyHolder = {
  record_id: string
  source: string
  project_record_id: string | null
  external_id: string | null
  key: string
}

/**
 * Whether a record task may take over the local row holding its project and key: only a collector
 * stand-in, and never one with a queued edit, which re-keying would orphan.
 */
export function isAdoptableStandIn(holder: TaskKeyHolder, queued: boolean): boolean {
  return (
    !queued &&
    holder.source !== 'local' &&
    holder.record_id ===
      trackerTaskRecordId(holder.project_record_id, holder.external_id, holder.key)
  )
}

/** The only constraint a retry can clear: the task's key was held by another local row. */
export const isKeyHeldError = (constraintError: string) =>
  constraintError.includes('task.project, task.key')

/** Whether applying a set-aside record task again can now succeed against its key's holder. */
export function setAsideTaskCanApply(
  holder: TaskKeyHolder | null,
  incomingId: string,
  queued: boolean,
): boolean {
  return !holder || holder.record_id === incomingId || isAdoptableStandIn(holder, queued)
}

export function taskKeyHolder(conn: Database, project: string, key: string) {
  const holder = conn
    .query<TaskKeyHolder, [string, string]>(
      `SELECT record_id,source,project_record_id,external_id,key FROM task WHERE project=? AND key=?`,
    )
    .get(project, key)
  if (!holder) return { holder: null, queued: false }
  const queued = Boolean(
    conn
      .query(`SELECT 1 FROM hosted_outbox WHERE table_name=? AND row_id=?`)
      .get(HOSTED_TASK_TABLE, holder.record_id),
  )
  return { holder, queued }
}

/** Re-key a stand-in to the record id before the record task is written; children follow. */
export function adoptStandInTask(
  conn: Database,
  incoming: { id: string; project: string; key: string },
): void {
  const { holder, queued } = taskKeyHolder(conn, incoming.project, incoming.key)
  if (
    !holder ||
    holder.record_id === incoming.id ||
    !setAsideTaskCanApply(holder, incoming.id, queued)
  )
    return
  persistTaskAdoptionsOn(conn, [
    { table: 'task', project: incoming.project, key: incoming.key, id: incoming.id },
  ])
}
