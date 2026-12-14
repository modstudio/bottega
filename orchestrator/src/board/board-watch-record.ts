// concern: board-watch-record
/** Owns the board watcher's one machine-local pull record. */

import type { Database } from 'bun:sqlite'
import { db, writableDb } from '../database/db.ts'
import { type BoardWatchRecord, nextBoardWatchRecord } from './board-watch-decision.ts'

export const BOARD_WATCH_LAST_PULL_KEY = 'board_watch_last_pull'

export type BoardWatchRecordRead = {
  record: BoardWatchRecord | null
  error: string | null
}

function parseBoardWatchRecord(value: string | null): BoardWatchRecordRead {
  if (value === null) return { record: null, error: null }
  try {
    const parsed = JSON.parse(value) as Partial<BoardWatchRecord>
    const pullAt = typeof parsed.pullAt === 'string' ? Date.parse(parsed.pullAt) : Number.NaN
    const appliedAt =
      typeof parsed.appliedAt === 'string' ? Date.parse(parsed.appliedAt) : parsed.appliedAt
    if (
      Number.isNaN(pullAt) ||
      (appliedAt !== null && (typeof appliedAt !== 'number' || Number.isNaN(appliedAt))) ||
      (parsed.lagMs !== null &&
        (typeof parsed.lagMs !== 'number' || !Number.isFinite(parsed.lagMs) || parsed.lagMs < 0))
    )
      throw new Error('invalid board watch pull record')
    return {
      record: {
        pullAt: parsed.pullAt!,
        appliedAt: parsed.appliedAt ?? null,
        lagMs: parsed.lagMs ?? null,
      },
      error: null,
    }
  } catch (cause) {
    return { record: null, error: cause instanceof Error ? cause.message : String(cause) }
  }
}

export function readBoardWatchRecord(database: Database = db()): BoardWatchRecordRead {
  const row = database
    .query<{ value: string }, [string]>('SELECT value FROM schema_meta WHERE key=?')
    .get(BOARD_WATCH_LAST_PULL_KEY)
  return parseBoardWatchRecord(row?.value ?? null)
}

export function recordBoardWatchPull(
  now: number,
  applied: number,
  lagMs: number | null,
  database: Database = writableDb(),
): void {
  const next = nextBoardWatchRecord(readBoardWatchRecord(database).record, now, applied, lagMs)
  database
    .query(
      'INSERT INTO schema_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    )
    .run(BOARD_WATCH_LAST_PULL_KEY, JSON.stringify(next))
}
