import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { db } from './db.ts'
import type { MirrorAdoption } from './hosted-tasks.ts'
import { pendingHostedEdit } from './pending-hosted-edit.ts'

const COLLISION_COUNT_KEY = 'task.adoption_collisions'

type TaskAdoption = Extract<MirrorAdoption, { table: 'task' }>
type AdoptionResult =
  | { kind: 'adopted' | 'ready' }
  | { kind: 'refused'; reason: string; collision: boolean }

export function adoptTaskIdOn(
  conn: Database,
  adoption: TaskAdoption,
  mode: 'pull' | 'check' | 'persist' = 'persist',
): AdoptionResult {
  const { project, key, id } = adoption
  const localId = conn
    .query<{ record_id: string }, [string, string]>(
      'SELECT record_id FROM task WHERE project=? AND key=?',
    )
    .get(project, key)?.record_id
  if (localId === id || (!localId && mode === 'pull')) return { kind: 'adopted' }

  const holder = conn
    .query<{ project: string; key: string }, [string]>(
      'SELECT project,key FROM task WHERE record_id=?',
    )
    .get(id)
  if (holder && (holder.project !== project || holder.key !== key)) {
    const local = localId ? ` (${localId})` : ''
    const reason =
      `cannot adopt ${project} ${key}${local}: hosted id ${id} already belongs locally to ${holder.project} ${holder.key}; ` +
      `inspect with \`${PLATFORM_SLUG} record collector-legs --quarantined\``
    if (mode === 'persist') {
      conn
        .query(
          `INSERT INTO setting(key,value) VALUES (?,1)
           ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1`,
        )
        .run(COLLISION_COUNT_KEY)
      console.error(`hub: ${reason}`)
    }
    return { kind: 'refused', reason, collision: true }
  }
  if (localId && pendingHostedEdit(conn, 'hub_task', localId)) {
    return {
      kind: 'refused',
      reason: `cannot adopt hosted id ${id} for ${project} ${key} (${localId}) with unsent edits; retry with \`${PLATFORM_SLUG} record sync\``,
      collision: false,
    }
  }
  if (mode === 'check') return { kind: 'ready' }
  conn.query('UPDATE task SET record_id=? WHERE project=? AND key=?').run(id, project, key)
  return { kind: 'adopted' }
}

export function persistTaskAdoptionsOn(conn: Database, adoptions: readonly TaskAdoption[]): number {
  let collisions = 0
  for (const adoption of adoptions) {
    const result = adoptTaskIdOn(conn, adoption)
    if (result.kind === 'refused' && result.collision) collisions++
  }
  return collisions
}

export function taskAdoptionCollisionCount(conn: Database = db()): number {
  const value = conn
    .query<{ value: string }, [string]>(`SELECT value FROM setting WHERE key=?`)
    .get(COLLISION_COUNT_KEY)?.value
  return Number(value ?? 0)
}
