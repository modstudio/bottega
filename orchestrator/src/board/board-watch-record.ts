// concern: board-watch-record
/** Owns the board watcher's one machine-local pull record. */

import type { Database } from 'bun:sqlite'
import { db, writableDb } from '../database/db.ts'
import { meta, setMeta } from './board-hosted-cache.ts'
import { type BoardWatchRecord, nextBoardWatchRecord } from './board-watch-decision.ts'

export const BOARD_WATCH_LAST_PULL_KEY = 'board_watch_last_pull'

function storedRecord(value: string | null): BoardWatchRecord | null {
  if (value === null) return null
  try {
    const parsed = JSON.parse(value) as Partial<BoardWatchRecord>
    if (
      typeof parsed.pullAt !== 'string' ||
      (parsed.appliedAt !== null && typeof parsed.appliedAt !== 'string') ||
      (parsed.lagMs !== null && typeof parsed.lagMs !== 'number')
    )
      return null
    return {
      pullAt: parsed.pullAt,
      appliedAt: parsed.appliedAt ?? null,
      lagMs: parsed.lagMs ?? null,
    }
  } catch {
    return null
  }
}

export function boardWatchLastPullValue(database: Database = db()): string | null {
  return meta(database, BOARD_WATCH_LAST_PULL_KEY)
}

export function recordBoardWatchPull(
  now: number,
  applied: number,
  lagMs: number | null,
  database: Database = writableDb(),
): void {
  const next = nextBoardWatchRecord(
    storedRecord(boardWatchLastPullValue(database)),
    now,
    applied,
    lagMs,
  )
  setMeta(database, BOARD_WATCH_LAST_PULL_KEY, JSON.stringify(next))
}
