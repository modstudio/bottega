import type { Database } from 'bun:sqlite'
import { db } from './db.ts'
import type { MirrorAdoption } from './hosted-tasks.ts'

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
