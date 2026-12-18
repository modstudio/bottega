// concern: board-relay-attempt-store
/** Owns the machine-local journal of board relay delivery attempts. */

import type { Database } from 'bun:sqlite'
import { newRecordId } from '../../../shared/record-id.ts'
import { db, writeTransaction } from '../database/db.ts'
import type { BoardRelayDeliveryStatus } from './board-relay-delivery.ts'

export const BOARD_REACH_RETENTION_HOURS = 30 * 24

const BOARD_RELAY_ATTEMPT_STATUSES = [
  'delivered',
  'held',
  'denied',
  'expired',
  'no-status',
  'socket-error',
] as const satisfies readonly BoardRelayDeliveryStatus[]

export type BoardRelayAttempt = {
  emissionId: string
  readerSession: string
  messageIds: readonly string[]
  status: BoardRelayDeliveryStatus
  recordedAt: string
}

export function recordBoardRelayAttempt(input: BoardRelayAttempt, database: Database): void {
  const insert = database.query(
    `INSERT INTO board_relay_attempt
     (record_id,emission_id,reader_session,message_source,message_record_id,status,recorded_at)
     VALUES (?,?,?,'hosted',?,?,?)`,
  )
  writeTransaction(() => {
    for (const messageId of input.messageIds)
      insert.run(
        newRecordId(),
        input.emissionId,
        input.readerSession,
        messageId,
        input.status,
        input.recordedAt,
      )
  }, database)
}

export function countBoardRelayAttemptsSince(
  recordedAt: string,
  database: Database,
): Record<BoardRelayDeliveryStatus, number> {
  const counts = Object.fromEntries(
    BOARD_RELAY_ATTEMPT_STATUSES.map((status) => [status, 0]),
  ) as Record<BoardRelayDeliveryStatus, number>
  const rows = database
    .query<{ status: BoardRelayDeliveryStatus; count: number }, [string]>(
      `SELECT status,COUNT(*) AS count FROM board_relay_attempt
       WHERE recorded_at>=? GROUP BY status`,
    )
    .all(recordedAt)
  for (const row of rows) counts[row.status] = row.count
  return counts
}

export function reapBoardRelayAttempts(clock = Date.now(), database: Database = db()): number {
  const cutoff = new Date(clock - BOARD_REACH_RETENTION_HOURS * 60 * 60 * 1_000).toISOString()
  return database.query('DELETE FROM board_relay_attempt WHERE recorded_at<?').run(cutoff).changes
}

/** The newest relay attempt status for one reader and message, or null when none was recorded. */
export function latestBoardRelayAttemptStatus(
  readerSession: string,
  messageId: string,
  database: Database,
): BoardRelayDeliveryStatus | null {
  return (
    database
      .query<{ status: BoardRelayDeliveryStatus }, [string, string]>(
        `SELECT status FROM board_relay_attempt WHERE reader_session=? AND message_record_id=?
         ORDER BY recorded_at DESC,rowid DESC LIMIT 1`,
      )
      .get(readerSession, messageId)?.status ?? null
  )
}
