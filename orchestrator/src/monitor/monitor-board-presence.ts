// concern: monitor-board-presence
/** Classifies live Claude sessions that have no board presence row. */

import type { Database } from 'bun:sqlite'
import { existsSync, readdirSync } from 'node:fs'
import { pidAlive } from '../../../shared/process-identity.ts'
import {
  livePresenceSessions,
  type PresenceFacts,
  readRegistry,
} from '../board/board-presence-sync.ts'
import { claudeSessionsDirectory } from '../board/board-relay-claude-socket.ts'
import { BOARD_WATCH_SLOW_INTERVAL_MS } from '../board/board-watch-decision.ts'
import { db } from '../database/db.ts'
import { projectAt } from '../project/projects.ts'
import { machineNames } from '../record/machine-identity.ts'
import { restartWatcher } from './monitor-board-watch.ts'
import type { MonitorCondition } from './monitor-types.ts'

/** One missed watcher cycle plus the cycle that records the session. */
export const BOARD_PRESENCE_GRACE_MS = 2 * BOARD_WATCH_SLOW_INTERVAL_MS
const NAMED_SESSIONS = 3

type BoardPresenceSession = {
  sessionId: string
  startedAt: number
  hasPresenceRow: boolean
}

export type BoardPresenceFacts = {
  machine: string
  platform: NodeJS.Platform
  sessions: BoardPresenceSession[]
}

/** Which live sessions lack a presence row past the grace period? One condition per machine. */
export function boardPresenceConditions(
  facts: BoardPresenceFacts,
  now: number,
): MonitorCondition[] {
  const missing = facts.sessions
    .filter(
      (session) => !session.hasPresenceRow && now - session.startedAt > BOARD_PRESENCE_GRACE_MS,
    )
    .sort((a, b) => a.startedAt - b.startedAt)
  const oldest = missing[0]
  if (!oldest) return []
  const ids = missing.slice(0, NAMED_SESSIONS).map((session) => session.sessionId)
  return [
    {
      kind: 'board-presence-missing',
      subject: `machine:${facts.machine}`,
      since: new Date(oldest.startedAt).toISOString(),
      ageMs: now - oldest.startedAt,
      detail: `Board presence is missing for ${missing.length} live Claude session(s) on ${facts.machine}: ${ids.join(', ')}.`,
      action: restartWatcher(facts.platform),
    },
  ]
}

export type BoardPresenceInput = {
  platform?: NodeJS.Platform
  sessionsDirectory?: string
  facts?: PresenceFacts
}

function presentSessionIds(database: Database, ids: string[]): Set<string> {
  if (ids.length === 0) return new Set()
  const marks = ids.map(() => '?').join(',')
  const rows = database
    .query(`SELECT session_id FROM presence WHERE session_id IN (${marks})`)
    .all(...ids) as { session_id: string }[]
  return new Set(rows.map((row) => row.session_id))
}

/** A missing registry directory means no Claude is installed; any other read failure is an observation error. */
function assertRegistryReadable(directory: string): void {
  try {
    readdirSync(directory)
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw cause
  }
}

export function observeBoardPresence(
  database: Database = db(),
  now = Date.now(),
  input: BoardPresenceInput = {},
): { conditions: MonitorCondition[]; errors: string[]; unobservedKinds: Set<never> } {
  const machine = machineNames().displayName
  try {
    const directory = input.sessionsDirectory ?? claudeSessionsDirectory(process.env)
    assertRegistryReadable(directory)
    const facts = input.facts ?? { pidAlive, socketExists: existsSync }
    const live = livePresenceSessions(readRegistry(directory), facts).filter(
      (session) => projectAt(session.cwd, database) !== null,
    )
    const present = presentSessionIds(
      database,
      live.map((session) => session.sessionId),
    )
    const sessions = live.map((session) => ({
      sessionId: session.sessionId,
      startedAt: session.startedAt,
      hasPresenceRow: present.has(session.sessionId),
    }))
    return {
      conditions: boardPresenceConditions(
        { machine, platform: input.platform ?? process.platform, sessions },
        now,
      ),
      errors: [],
      unobservedKinds: new Set(),
    }
  } catch (cause) {
    return {
      conditions: [],
      errors: [
        `board presence observation on ${machine}: ${String((cause as Error).message ?? cause)}`,
      ],
      unobservedKinds: new Set(),
    }
  }
}
