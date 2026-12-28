// concern: outbox-enqueue
/** Owns insertion of pending hosted-record evidence and its best-effort sync signal. */

import type { Database } from 'bun:sqlite'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import {
  RECORD_SYNC_PENDING_MARKER,
  recordSyncQueueDirectory,
  type StateEnvironment,
} from '../../../shared/state-directory.ts'
import { sessionId } from '../database/session-identity.ts'
import { afterWriteCommit } from '../database/write-commit-effects.ts'
import { PENDING_OUTBOX_PREDICATE_SQL } from './outbox-read.ts'
import { stringifyOutboxPayload } from './outbox-sanitize.ts'

export type OutboxInsert = {
  recordId: string
  kind: string
  rowId: string
  payload: string
  createdAt: string
}

export type PendingOutboxRefresh = {
  id: number
  payload: string
  createdAt: string
}

const RECORD_SYNC_EFFECT = 'record-sync'

/** Signal launchd without allowing marker failures to affect the database write. */
function signalRecordSync(env: StateEnvironment = process.env): void {
  try {
    const directory = recordSyncQueueDirectory(env)
    mkdirSync(directory, { recursive: true })
    closeSync(openSync(join(directory, RECORD_SYNC_PENDING_MARKER), 'w'))
  } catch {
    // StartInterval remains the retry and missed-signal backstop.
  }
}

/** Request record sync after the owning transaction commits. */
export function signalRecordSyncAfterWriteCommit(
  database: Database,
  env: StateEnvironment = process.env,
): void {
  afterWriteCommit(database, () => signalRecordSync(env), RECORD_SYNC_EFFECT)
}

/** Insert one outbox row with the caller's values, then request prompt record sync. */
export function insertOutboxRow(
  database: Database,
  row: OutboxInsert,
  env: StateEnvironment = process.env,
): number {
  const inserted = database
    .query<{ id: number }, [string, string, string, string, string, string | null]>(
      `INSERT INTO outbox (record_id,kind,row_id,payload,created_at,actor_session)
       VALUES (?,?,?,?,?,?) RETURNING id`,
    )
    .get(row.recordId, row.kind, row.rowId, row.payload, row.createdAt, sessionId(database, env))!
  signalRecordSyncAfterWriteCommit(database, env)
  return inserted.id
}

/** Refresh one pending outbox row, then request prompt record sync. */
export function refreshPendingOutboxRow(
  database: Database,
  row: PendingOutboxRefresh,
  env: StateEnvironment = process.env,
): void {
  database
    .query(
      `UPDATE outbox
          SET payload=?,created_at=?,attempts=0,last_error=NULL,
              actor_session=COALESCE(?,actor_session)
        WHERE id=?`,
    )
    .run(row.payload, row.createdAt, sessionId(database, env), row.id)
  signalRecordSyncAfterWriteCommit(database, env)
}

export const PENDING_PAYLOADS_OF_KIND_SQL = `SELECT id,kind,payload FROM outbox
  WHERE ${PENDING_OUTBOX_PREDICATE_SQL} AND +kind=?`

type StoredPayload = { id: number; kind: string; payload: string }
type RewritePayload = (kind: string, payload: Record<string, unknown>) => boolean

/** Rewrite unsent payloads, including quarantined and retired rows. */
export function rewritePendingOutboxPayloads(
  database: Database,
  rewrite: RewritePayload,
  env: StateEnvironment = process.env,
): number {
  const rows = database
    .query<StoredPayload, []>('SELECT id,kind,payload FROM outbox WHERE synced_at IS NULL')
    .all()
  return rewriteOutboxPayloads(database, rows, rewrite, env)
}

/** Rewrite unsent, unquarantined, unretired payloads of one kind. */
export function rewriteDeliverableOutboxPayloadsOfKind(
  database: Database,
  kind: string,
  rewrite: RewritePayload,
  env: StateEnvironment = process.env,
): number {
  const rows = database.query<StoredPayload, [string]>(PENDING_PAYLOADS_OF_KIND_SQL).all(kind)
  return rewriteOutboxPayloads(database, rows, rewrite, env)
}

function rewriteOutboxPayloads(
  database: Database,
  rows: StoredPayload[],
  rewrite: RewritePayload,
  env: StateEnvironment,
): number {
  let rewritten = 0
  for (const row of rows) {
    let payload: unknown
    try {
      payload = JSON.parse(row.payload)
    } catch {
      continue
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue
    if (!rewrite(row.kind, payload as Record<string, unknown>)) continue
    rewritten += rewriteUnsentOutboxPayload(database, row, payload as Record<string, unknown>)
  }
  if (rewritten > 0) signalRecordSyncAfterWriteCommit(database, env)
  return rewritten
}

/** Replace the stored payload while preserving its delivery history. */
export function rewriteUnsentOutboxPayload(
  database: Database,
  row: StoredPayload,
  payload: Record<string, unknown>,
): number {
  return database
    .query('UPDATE outbox SET payload=? WHERE id=? AND payload=? AND synced_at IS NULL')
    .run(
      stringifyOutboxPayload(row.kind, payload, { sanitizedForRules: true }),
      row.id,
      row.payload,
    ).changes
}
