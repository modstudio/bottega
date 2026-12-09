// concern: record-board-reach
/** Reads bounded hosted receipt facts for the board delivery-delay measure. */

import type { SQL } from 'bun'
import { nullableRecordIso, recordIso } from '../../../shared/record-timestamp.ts'
import {
  BOARD_REACH_PAGE_LIMIT,
  type HostedBoardReachPage,
  type HostedBoardReachReceipt,
  parseBoardPurpose,
} from './record-board-contract.ts'
import { type BoardTenant, boardUuidArray, withBoardTenant } from './record-board-tx.ts'
import { encodeRecordCursor, type RecordCursor } from './record-cursor.ts'

type ReachRow = Record<string, unknown> & { id: string; posted_at: unknown }

const reachReceipt = (row: ReachRow): HostedBoardReachReceipt => ({
  id: String(row.id),
  messageId: String(row.message_id),
  kind: String(row.kind),
  purpose: row.purpose == null ? null : parseBoardPurpose(String(row.purpose)),
  authorSession: row.author_session === null ? null : String(row.author_session),
  readerSession: String(row.reader_session),
  readerMachine: row.reader_machine === null ? null : String(row.reader_machine),
  postedAt: recordIso(row.posted_at),
  sessionStartedAt: recordIso(row.session_started_at),
  deliveredAt: nullableRecordIso(row.delivered_at),
})

async function readReachRows(
  tx: SQL,
  input: {
    spaceIds: readonly string[]
    userId: string
    since: string
    after?: RecordCursor
    limit: number
  },
): Promise<ReachRow[]> {
  const afterAt = input.after?.at ?? input.since
  const afterId = input.after?.id ?? '00000000-0000-0000-0000-000000000000'
  return (await tx`
    SELECT receipt.id, receipt.message_id, message.kind, message.purpose,
      message.author_session, receipt.reader_session,
      COALESCE(machine.short_name, machine.display_name, machine.name) AS reader_machine,
      message.created_at AS posted_at,
      COALESCE(presence.first_seen, message.created_at) AS session_started_at,
      receipt.delivered_at
    FROM board_receipt receipt
    JOIN board_message message ON message.id=receipt.message_id
    LEFT JOIN LATERAL (
      SELECT candidate.machine_id, candidate.first_seen
      FROM board_presence candidate
      WHERE candidate.user_id=receipt.reader_user_id
        AND candidate.session=receipt.reader_session
        AND candidate.space_id = ANY(${boardUuidArray(tx, input.spaceIds)})
      ORDER BY candidate.last_seen DESC
      LIMIT 1
    ) presence ON true
    LEFT JOIN machine ON machine.id=presence.machine_id
    WHERE message.created_at >= ${input.since}::timestamptz
      AND receipt.reader_user_id = ${input.userId}::uuid
      AND (message.created_at, receipt.id) > (${afterAt}::timestamptz, ${afterId}::uuid)
    ORDER BY message.created_at, receipt.id
    LIMIT ${input.limit + 1}
  `) as ReachRow[]
}

export async function listHostedBoardReach(
  input: BoardTenant & { since: string; after?: RecordCursor; limit?: number },
): Promise<HostedBoardReachPage> {
  const limit = input.limit ?? BOARD_REACH_PAGE_LIMIT
  return withBoardTenant(input, false, async (tx) => {
    const rows = await readReachRows(tx, {
      spaceIds: input.spaceIds ?? [input.spaceId],
      userId: input.userId,
      since: input.since,
      after: input.after,
      limit,
    })
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    return {
      items: page.map(reachReceipt),
      nextCursor:
        rows.length > limit && last
          ? encodeRecordCursor({ at: recordIso(last.posted_at), id: String(last.id) })
          : null,
    }
  })
}
