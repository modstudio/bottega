// concern: board-canary-store
/** Reads which cached or local board messages carry the canary topic. Must not decide acknowledgement or causes. */

import type { Database } from 'bun:sqlite'
import type { HostedBoardMessage } from '../record/record-board-contract.ts'
import { requireLocalBoardRead } from './board-local-read-guard.ts'
import type { BoardLocality } from './board-mode.ts'
import { BOARD_CANARY_TOPIC } from './board-reach-canary.ts'

const placeholders = (ids: readonly string[]) => ids.map(() => '?').join(',')

function localCanaryMessageIds(
  database: Database,
  ids: readonly string[],
  local: { env: Record<string, string | undefined>; locality: BoardLocality },
): string[] {
  requireLocalBoardRead(local.env, database, local.locality)
  return database
    .query<{ id: string }, string[]>(
      `SELECT DISTINCT message_record_id AS id FROM board_message_tag
       WHERE kind='topic' AND value='${BOARD_CANARY_TOPIC}' AND message_record_id IN (${placeholders(ids)})`,
    )
    .all(...ids)
    .map((row) => row.id)
}

/** Which of these message ids carry the canary topic, in the store the source names. */
export function canaryMessageIds(
  database: Database,
  source: 'local' | 'hosted',
  ids: readonly string[],
  local: { env: Record<string, string | undefined>; locality: BoardLocality },
): Set<string> {
  if (ids.length === 0) return new Set()
  if (source === 'local') return new Set(localCanaryMessageIds(database, ids, local))
  return new Set(
    database
      .query<{ id: string }, string[]>(
        `SELECT DISTINCT message_id AS id FROM hosted_board_message_tag_cache
         WHERE kind='topic' AND value='${BOARD_CANARY_TOPIC}' AND message_id IN (${placeholders(ids)})`,
      )
      .all(...ids)
      .map((row) => row.id),
  )
}

/** The one definition of a cached message that carries the canary topic; `cached` names the message row. */
const CACHED_CANARY_PREDICATE = `WHERE EXISTS (
         SELECT 1 FROM hosted_board_message_tag_cache tag
         WHERE tag.message_id=cached.id AND tag.kind='topic' AND tag.value='${BOARD_CANARY_TOPIC}'
       )`

export type HostedCanaryMessage = { id: string; postedAt: string; authorSession: string | null }

/** Every canary notice this machine's hosted cache holds; the cache outlives the longest reach window. */
export function hostedCanaryMessages(database: Database): HostedCanaryMessage[] {
  return database
    .query<{ payload: string }, []>(
      `SELECT payload FROM hosted_board_message_cache cached
       ${CACHED_CANARY_PREDICATE} ORDER BY rowid`,
    )
    .all()
    .map((row) => JSON.parse(row.payload) as HostedBoardMessage)
    .map((message) => ({
      id: message.id,
      postedAt: message.createdAt,
      authorSession: message.authorSession,
    }))
}

/** Posting time of the newest canary in the hosted cache; null when the cache holds none. Reads one row. */
export function newestHostedCanaryPostedAt(database: Database): string | null {
  const row = database
    .query<{ payload: string }, []>(
      `SELECT payload FROM hosted_board_message_cache cached
       ${CACHED_CANARY_PREDICATE} ORDER BY rowid DESC LIMIT 1`,
    )
    .get()
  return row ? (JSON.parse(row.payload) as HostedBoardMessage).createdAt : null
}
