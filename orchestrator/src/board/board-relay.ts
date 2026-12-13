// concern: board-relay
/** Gathers cached board facts, applies relay policy, and stamps only confirmed socket deliveries. */

import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { readMachineValue } from '../../../shared/machine-config.ts'
import { writableDb } from '../database/db.ts'
import type { HostedBoardMessage } from '../record/record-board-contract.ts'
import { cachedRows, claimCachedHostedForPush } from './board-hosted-cache.ts'
import { markBoardDeliveryDelivered } from './board-push-service.ts'
import type { BoardRelayDeliveryPort } from './board-relay-delivery.ts'
import { type BoardRelayMessage, boardRelayBurst } from './board-relay-policy.ts'

type RelayReader = { session: string; project: string }

export type BoardRelay = { afterSuccessfulPull(): Promise<void> }

function relayReaders(database: Database): RelayReader[] {
  return database
    .query<RelayReader, []>(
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
    audience: message.audience,
    originProject: message.origin.project,
    ackRequired: message.ackRequired,
    acceptedReplyId: message.acceptedReplyId,
    rootAuthorSession: root?.authorSession ?? null,
    addressedReply: message.kind === 'reply',
    text,
  }
}

export function createBoardRelay(input: {
  delivery: BoardRelayDeliveryPort
  database?: Database
  clock?: () => number
  env?: Record<string, string | undefined>
  markDelivered?: typeof markBoardDeliveryDelivered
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
          if (status !== 'delivered') continue
          await (input.markDelivered ?? markBoardDeliveryDelivered)({
            session: reader.session,
            ids: burst.messageIds,
            emissionId: randomUUID(),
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
