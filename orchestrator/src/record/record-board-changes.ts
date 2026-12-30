// concern: record-board-changes
/** Owns the hosted board change cursor. Must not know HTTP or local stores. */

import type { BoardTag } from '../board/board-tags.ts'
import {
  BOARD_CHANGES_PAGE_LIMIT,
  type HostedBoardChange,
  type HostedBoardChanges,
  type HostedBoardPresenceInput,
  RecordBoardError,
} from './record-board-contract.ts'
import { hostedBoardTags } from './record-board-message-tags.ts'
import { hostedBoardMessageView } from './record-board-messages.ts'
import { upsertHostedBoardPresence } from './record-board-presence.ts'
import { hostedBoardReceiptView } from './record-board-receipts.ts'
import {
  type BoardTenant,
  boardUuidArray,
  hostedBoardSpaceSql,
  withBoardTenant,
} from './record-board-tx.ts'

export async function readHostedBoardHead(input: BoardTenant): Promise<string> {
  return withBoardTenant(input, false, async (tx) => {
    const rows = (await tx`
      SELECT COALESCE(max(revision), 0)::text AS revision FROM board_message
    `) as { revision: string }[]
    return rows[0]?.revision ?? '0'
  })
}

export async function listHostedBoardChanges(
  input: BoardTenant & {
    after: string
    limit?: number
    machineId?: string | null
    presence?: HostedBoardPresenceInput[]
  },
): Promise<HostedBoardChanges> {
  if (!/^\d+$/.test(input.after)) {
    throw new RecordBoardError('board changes after must be a non-negative integer revision', 400)
  }
  const limit = input.limit ?? BOARD_CHANGES_PAGE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > BOARD_CHANGES_PAGE_LIMIT) {
    throw new RecordBoardError(
      `board changes limit must be between 1 and ${BOARD_CHANGES_PAGE_LIMIT}`,
      400,
    )
  }
  const clock = Date.now()
  return withBoardTenant(input, false, async (tx) => {
    await upsertHostedBoardPresence(tx, input)
    const messages = (await tx`
      SELECT board_message.*, ${hostedBoardSpaceSql(tx)}, project.name AS author_project_name
      FROM board_message
      LEFT JOIN project ON project.id=board_message.author_project_id
      WHERE board_message.revision > ${input.after}::bigint
      ORDER BY board_message.revision
      LIMIT ${limit}
    `) as Record<string, unknown>[]
    if (messages.length === 0) return { userId: input.userId, items: [], highestRevision: null }
    const ids = messages.map((row) => String(row.id))
    const tagRows = (await tx`
      SELECT message_id, kind, value, origin FROM board_message_tag
      WHERE message_id = ANY(COALESCE(${boardUuidArray(tx, ids)}, ARRAY[]::uuid[]))
      ORDER BY kind, value, origin
    `) as Record<string, unknown>[]
    const receiptRows = (await tx`
      SELECT message_id, reader_user_id, reader_session, reader_run_record_id, audience_at_posting,
        delivered_at, acknowledged_at, successor
      FROM board_receipt
      WHERE reader_user_id=${input.userId}::uuid
        AND message_id = ANY(COALESCE(${boardUuidArray(tx, ids)}, ARRAY[]::uuid[]))
    `) as Record<string, unknown>[]
    const tagsByMessage = new Map<string, BoardTag[]>()
    for (const row of tagRows) {
      const id = String(row.message_id)
      const list = tagsByMessage.get(id) ?? []
      list.push(...hostedBoardTags([row]))
      tagsByMessage.set(id, list)
    }
    const receiptsByMessage = new Map<string, HostedBoardChange['receipts']>()
    for (const row of receiptRows) {
      const id = String(row.message_id)
      const list = receiptsByMessage.get(id) ?? []
      list.push(hostedBoardReceiptView(row))
      receiptsByMessage.set(id, list)
    }
    const items = messages.map((row) => {
      const id = String(row.id)
      const tags = tagsByMessage.get(id) ?? []
      return {
        message: hostedBoardMessageView(row, tags, clock),
        tags,
        receipts: receiptsByMessage.get(id) ?? [],
      }
    })
    return {
      userId: input.userId,
      items,
      highestRevision: items.at(-1)?.message.revision ?? null,
    }
  })
}
