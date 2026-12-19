// concern: monitor-board-relay
/** Raises a condition when live sessions run on a machine whose board relay is off. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readMachineValue } from '../../../shared/machine-config.ts'
import { machineNames } from '../record/machine-identity.ts'
import { type BoardPresenceInput, liveProjectSessions } from './monitor-board-presence.ts'
import type { MonitorCondition } from './monitor-types.ts'

const NAMED_SESSIONS = 3

export type BoardRelayFacts = {
  machine: string
  platform: NodeJS.Platform
  relayOn: boolean
  sessions: { sessionId: string; startedAt: number }[]
}

/** Is the relay off while a live session in a registered project depends on hooks alone? One condition per machine. */
export function boardRelayConditions(facts: BoardRelayFacts, now: number): MonitorCondition[] {
  if (facts.relayOn) return []
  const live = [...facts.sessions].sort((a, b) => a.startedAt - b.startedAt)
  const oldest = live[0]
  if (!oldest) return []
  const ids = live.slice(0, NAMED_SESSIONS).map((session) => session.sessionId)
  return [
    {
      kind: 'board-relay-off',
      subject: `machine:${facts.machine}`,
      since: new Date(oldest.startedAt).toISOString(),
      ageMs: now - oldest.startedAt,
      detail: `Board relay is off on ${facts.machine} with ${live.length} live Claude session(s): ${ids.join(', ')}.`,
      action: `run ${PLATFORM_SLUG} config set board.relay on --machine`,
    },
  ]
}

export type BoardRelayInput = BoardPresenceInput & { relayOn?: boolean }

export function observeBoardRelay(
  database: Database,
  now = Date.now(),
  input: BoardRelayInput = {},
): { conditions: MonitorCondition[]; errors: string[]; unobservedKinds: Set<never> } {
  const machine = machineNames().displayName
  try {
    const sessions = liveProjectSessions(database, input).map((session) => ({
      sessionId: session.sessionId,
      startedAt: session.startedAt,
    }))
    const relayOn = input.relayOn ?? readMachineValue('board.relay') === 'on'
    return {
      conditions: boardRelayConditions(
        { machine, platform: input.platform ?? process.platform, relayOn, sessions },
        now,
      ),
      errors: [],
      unobservedKinds: new Set(),
    }
  } catch (cause) {
    return {
      conditions: [],
      errors: [
        `board relay observation on ${machine}: ${String((cause as Error).message ?? cause)}`,
      ],
      unobservedKinds: new Set(),
    }
  }
}
