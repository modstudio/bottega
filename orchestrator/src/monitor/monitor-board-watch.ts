// concern: monitor-board-watch
/** Classifies the machine-local board watcher pull record. */

import type { Database } from 'bun:sqlite'
import { boardWatchUnitName } from '../../../shared/board-watch.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { BoardWatchRecord } from '../board/board-watch-decision.ts'
import { boardWatchLastPullValue } from '../board/board-watch-record.ts'
import { db } from '../database/db.ts'
import { machineNames } from '../record/machine-identity.ts'
import type { MonitorCondition } from './monitor-types.ts'

export const BOARD_WATCH_LAG_TARGET_MS = 120_000
export const BOARD_WATCH_LAG_WINDOW_MS = 30 * 60_000
export const BOARD_WATCH_SILENT_MS = 15 * 60_000
export const BOARD_WATCH_STALE_KEY_MS = 7 * 24 * 60 * 60_000

export type BoardWatchFacts = {
  machine: string
  platform: NodeJS.Platform
  value: string | null
}

function parsedRecord(value: string | null): {
  record: BoardWatchRecord | null
  error: string | null
} {
  if (value === null) return { record: null, error: null }
  try {
    const record = JSON.parse(value) as Partial<BoardWatchRecord>
    const pullAt = typeof record.pullAt === 'string' ? Date.parse(record.pullAt) : Number.NaN
    const appliedAt =
      typeof record.appliedAt === 'string' ? Date.parse(record.appliedAt) : record.appliedAt
    if (
      Number.isNaN(pullAt) ||
      (appliedAt !== null && (typeof appliedAt !== 'number' || Number.isNaN(appliedAt))) ||
      (record.lagMs !== null &&
        (typeof record.lagMs !== 'number' || !Number.isFinite(record.lagMs) || record.lagMs < 0))
    )
      throw new Error('invalid board watch pull record')
    return {
      record: {
        pullAt: record.pullAt!,
        appliedAt: record.appliedAt ?? null,
        lagMs: record.lagMs ?? null,
      },
      error: null,
    }
  } catch (cause) {
    return { record: null, error: cause instanceof Error ? cause.message : String(cause) }
  }
}

function watcherLog(platform: NodeJS.Platform): string {
  return platform === 'linux'
    ? `journalctl --user -u ${boardWatchUnitName(platform)}`
    : '~/Library/Logs/orch-board-watch/launchd.log'
}

function restartWatcher(platform: NodeJS.Platform): string {
  const unit = boardWatchUnitName(platform)
  return platform === 'linux'
    ? `run systemctl --user restart ${unit}`
    : `run launchctl kickstart -k gui/$(id -u)/${unit}`
}

/** Classify lag and silence from one already-observed watcher record. */
export function boardWatchConditions(facts: BoardWatchFacts, now: number): MonitorCondition[] {
  const record = parsedRecord(facts.value).record
  if (!record) return []
  const pullAt = Date.parse(record.pullAt)
  const pullAge = now - pullAt
  if (pullAge < 0 || pullAge >= BOARD_WATCH_STALE_KEY_MS) return []
  const conditions: MonitorCondition[] = []
  if (record.appliedAt !== null && record.lagMs !== null) {
    const appliedAt = Date.parse(record.appliedAt)
    const appliedAge = now - appliedAt
    if (
      appliedAge >= 0 &&
      appliedAge <= BOARD_WATCH_LAG_WINDOW_MS &&
      record.lagMs > BOARD_WATCH_LAG_TARGET_MS
    )
      conditions.push({
        kind: 'board-watch-lag',
        subject: `machine:${facts.machine}`,
        since: record.appliedAt,
        ageMs: appliedAge,
        detail: `Board watcher on ${facts.machine} last applied a pull with ${record.lagMs}ms lag.`,
        action: `run ${PLATFORM_SLUG} board reach --hours 1; inspect ${watcherLog(facts.platform)}`,
      })
  }
  if (pullAge > BOARD_WATCH_SILENT_MS)
    conditions.push({
      kind: 'board-watch-silent',
      subject: `machine:${facts.machine}`,
      since: record.pullAt,
      ageMs: pullAge,
      detail: `Board watcher on ${facts.machine} has not completed a pull for ${pullAge}ms.`,
      action: restartWatcher(facts.platform),
    })
  return conditions
}

export function observeBoardWatch(
  database: Database = db(),
  now = Date.now(),
  platform: NodeJS.Platform = process.platform,
): { conditions: MonitorCondition[]; errors: string[]; unobservedKinds: Set<never> } {
  const machine = machineNames().displayName
  try {
    const value = boardWatchLastPullValue(database)
    const parsed = parsedRecord(value)
    if (parsed.error)
      return {
        conditions: [],
        errors: [`board watcher observation on ${machine}: ${parsed.error}`],
        unobservedKinds: new Set(),
      }
    return {
      conditions: boardWatchConditions({ machine, platform, value }, now),
      errors: [],
      unobservedKinds: new Set(),
    }
  } catch (cause) {
    return {
      conditions: [],
      errors: [
        `board watcher observation on ${machine}: ${String((cause as Error).message ?? cause)}`,
      ],
      unobservedKinds: new Set(),
    }
  }
}
