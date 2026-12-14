// concern: monitor-board-watch
/** Classifies the machine-local board watcher pull record. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { BOARD_WATCH_SCHEDULE_LABEL, SYSTEMD_UNITS } from '../../../shared/schedule-policy.ts'
import type { BoardWatchRecord } from '../board/board-watch-decision.ts'
import { readBoardWatchRecord } from '../board/board-watch-record.ts'
import { db } from '../database/db.ts'
import { machineNames } from '../record/machine-identity.ts'
import type { MonitorCondition } from './monitor-types.ts'

const BOARD_WATCH_LAG_TARGET_MS = 120_000
export const BOARD_WATCH_LAG_WINDOW_MS = 30 * 60_000
const BOARD_WATCH_SILENT_MS = 15 * 60_000

export type BoardWatchFacts = {
  machine: string
  platform: NodeJS.Platform
  record: BoardWatchRecord | null
  error: string | null
}

function boardWatchUnitName(platform: NodeJS.Platform): string {
  return platform === 'linux'
    ? SYSTEMD_UNITS[BOARD_WATCH_SCHEDULE_LABEL][0]!
    : BOARD_WATCH_SCHEDULE_LABEL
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
  const record = facts.record
  if (!record) return []
  const pullAt = Date.parse(record.pullAt)
  const pullAge = now - pullAt
  if (pullAge < 0) return []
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
    const observed = readBoardWatchRecord(database)
    if (observed.error)
      return {
        conditions: [],
        errors: [`board watcher observation on ${machine}: ${observed.error}`],
        unobservedKinds: new Set(),
      }
    return {
      conditions: boardWatchConditions({ machine, platform, ...observed }, now),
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
