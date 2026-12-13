// concern: board-relay
/** Gathers cached board facts, applies relay policy, and stamps only confirmed socket deliveries. */

import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { readMachineValue } from '../../../shared/machine-config.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { writableDb } from '../database/db.ts'
import type { HostedBoardMessage } from '../record/record-board-contract.ts'
import { cachedRows, claimCachedHostedForPush } from './board-hosted-cache.ts'
import { markBoardDeliveryDelivered } from './board-push-service.ts'
import {
  BOARD_REACH_RETENTION_HOURS,
  noteBoardReachRecordingFailure,
} from './board-reach.ts'
import type { BoardRelayDeliveryPort, BoardRelayDeliveryStatus } from './board-relay-delivery.ts'
import {
  type BoardRelayMessage,
  type BoardRelayReader,
  boardRelayBurst,
  boardRelayDeliveryAction,
} from './board-relay-policy.ts'

export type BoardRelay = { afterSuccessfulPull(): Promise<void> }

type BoardRelayAttempt = {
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
  database.transaction(() => {
    for (const messageId of input.messageIds)
      insert.run(
        newRecordId(),
        input.emissionId,
        input.readerSession,
        messageId,
        input.status,
        input.recordedAt,
      )
  })()
}

export function reapBoardRelayAttempts(clock = Date.now(), database: Database = writableDb()): number {
  const cutoff = new Date(clock - BOARD_REACH_RETENTION_HOURS * 60 * 60 * 1_000).toISOString()
  return database.query('DELETE FROM board_relay_attempt WHERE recorded_at<?').run(cutoff).changes
}

function relayReaders(database: Database): BoardRelayReader[] {
  return database
    .query<BoardRelayReader, []>(
      `SELECT session_id AS session,project FROM presence
       WHERE role='architect' ORDER BY session_id`,
    )
    .all()
}

function relayMessage(
  message: HostedBoardMessage,
  root: HostedBoardMessage | undefined,
  text: string,
): BoardRelayMessage {
  return {
    id: message.id,
    kind: message.kind,
    purpose: message.purpose ?? null,
    authorSession: message.authorSession,
    ackRequired: message.ackRequired,
    acceptedReplyId: message.acceptedReplyId,
    rootAuthorSession: root?.authorSession ?? null,
    text,
  }
}

export function createBoardRelay(input: {
  delivery: BoardRelayDeliveryPort
  database?: Database
  clock?: () => number
  env?: Record<string, string | undefined>
  markDelivered?: typeof markBoardDeliveryDelivered
  recordAttempt?: typeof recordBoardRelayAttempt
}): BoardRelay {
  const seen = new Set<string>()
  const clock = input.clock ?? Date.now
  return {
    async afterSuccessfulPull() {
      const database = input.database ?? writableDb()
      const rows = cachedRows(database)
      const byId = new Map(rows.map((row) => [row.message.id, row.message]))
      const currentKeys = new Set<string>()
      for (const reader of relayReaders(database)) {
        try {
          const pending = await claimCachedHostedForPush(
            reader.session,
            false,
            clock(),
            database,
            false,
            null,
            undefined,
            [],
          )
          const facts = pending.notices.flatMap((notice) => {
            const message = byId.get(notice.id)
            if (!message) return []
            const root = message.threadRootId ? byId.get(message.threadRootId) : undefined
            return [relayMessage(message, root, notice.text)]
          })
          for (const fact of facts) currentKeys.add(`${reader.session}\0${fact.id}`)
          const readerSeen = new Set(
            facts
              .filter((fact) => seen.has(`${reader.session}\0${fact.id}`))
              .map((fact) => fact.id),
          )
          const burst = boardRelayBurst(facts, reader, readerSeen)
          if (!burst) continue
          for (const id of burst.messageIds) seen.add(`${reader.session}\0${id}`)
          const status = await input.delivery.deliver({
            session: reader.session,
            notice: burst.notice,
          })
          const emissionId = randomUUID()
          const recordedAt = new Date(clock()).toISOString()
          try {
            const recordAttempt = input.recordAttempt ?? recordBoardRelayAttempt
            recordAttempt(
              {
                emissionId,
                readerSession: reader.session,
                messageIds: burst.messageIds,
                status,
                recordedAt,
              },
              database,
            )
          } catch {
            try {
              noteBoardReachRecordingFailure(database, recordedAt)
            } catch {
              // Failure evidence is best effort; relay delivery and stamping must continue.
            }
          }
          if (boardRelayDeliveryAction(status) === 'fall-back') continue
          await (input.markDelivered ?? markBoardDeliveryDelivered)({
            session: reader.session,
            ids: burst.messageIds,
            emissionId,
            deliveryPoint: 'socket-relay',
            database,
            env: input.env ?? process.env,
            clock: clock(),
          })
        } catch {
          // A relay failure deliberately leaves the receipt pending for the heartbeat path.
        }
      }
      for (const key of seen) if (!currentKeys.has(key)) seen.delete(key)
    },
  }
}

export function boardRelayEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return readMachineValue('board.relay', env) === 'on'
}
