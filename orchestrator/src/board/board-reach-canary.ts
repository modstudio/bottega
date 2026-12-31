// concern: board-reach-canary
/** Purely decides when a canary is acknowledged by the service and why a canary target was not reached. */

import type { BoardRelayDeliveryStatus } from './board-relay-delivery.ts'

export const BOARD_CANARY_TOPIC = 'canary'
/** The canary is reached when acknowledged inside this many seconds of posting. */
export const BOARD_CANARY_PASS_SECONDS = 120
/** A watcher whose last pull is older than this is not watching. */
const BOARD_CANARY_WATCHER_STALE_SECONDS = 120

/** Delivery points where a hook emission is the receiver's session showing the notice. */
const HOOK_DELIVERY_POINTS = ['session-start', 'after-tool-call', 'stop']

/** A hook point shows the notice to the session; a socket write or monitor tick is not receipt. */
export function isCanaryAcknowledgement(point: string, topics: readonly string[]): boolean {
  return HOOK_DELIVERY_POINTS.includes(point) && topics.includes(BOARD_CANARY_TOPIC)
}

export const BOARD_CANARY_CAUSES = [
  'no-presence-row',
  'relay-off',
  'held-by-receiver',
  'no-watcher',
  'idle',
  'awaiting-step',
  'unknown',
] as const
type BoardCanaryCause = (typeof BOARD_CANARY_CAUSES)[number]

export type BoardCanaryFacts = {
  /** Seconds from posting to acknowledgement; null when not acknowledged. */
  acknowledgedAfterSeconds: number | null
  /** Seconds since the relay stamped the receipt delivered; null when no delivered receipt exists. */
  deliveredAgeSeconds: number | null
  presenceRow: boolean
  /** True when the target session runs on the machine reading the report. */
  local: boolean
  /** The local registry's state for the session; null when it has no entry. */
  registryState: 'busy' | 'waiting' | 'idle' | null
  relayEnabled: boolean
  /** Status of the latest relay attempt for this session and message; null when none. */
  relayStatus: BoardRelayDeliveryStatus | null
  /** Seconds since the watcher's last pull; null when it never pulled. */
  lastPullAgeSeconds: number | null
  /** False when the watcher's pull record exists but cannot be read, so its age is not known. */
  watcherReadable: boolean
}

export type BoardCanaryOutcome =
  | { reached: true; seconds: number }
  | { reached: false; cause: BoardCanaryCause; ageSeconds?: number }

/** Why one target did or did not acknowledge: an acknowledgement wins over every other fact, then a delivered receipt. */
export function classifyCanaryTarget(facts: BoardCanaryFacts): BoardCanaryOutcome {
  if (facts.acknowledgedAfterSeconds !== null)
    return { reached: true, seconds: facts.acknowledgedAfterSeconds }
  // The relay wrote the notice into the session and no hook has run since: it waits for a step boundary.
  if (facts.deliveredAgeSeconds !== null)
    return { reached: false, cause: 'awaiting-step', ageSeconds: facts.deliveredAgeSeconds }
  if (!facts.presenceRow) return { reached: false, cause: 'no-presence-row' }
  // Relay, watcher and registry facts exist only on the machine that runs the session.
  if (!facts.local) return { reached: false, cause: 'unknown' }
  if (!facts.relayEnabled) return { reached: false, cause: 'relay-off' }
  if (facts.relayStatus === 'held') return { reached: false, cause: 'held-by-receiver' }
  if (!facts.watcherReadable) return { reached: false, cause: 'unknown' }
  if (
    facts.lastPullAgeSeconds === null ||
    facts.lastPullAgeSeconds > BOARD_CANARY_WATCHER_STALE_SECONDS
  )
    return { reached: false, cause: 'no-watcher' }
  if (facts.registryState === 'idle') return { reached: false, cause: 'idle' }
  return { reached: false, cause: 'unknown' }
}

export type BoardCanaryTarget = {
  session: string
  machine: string | null
  outcome: BoardCanaryOutcome
}

/** Counts reached targets and each cause, so a report states one number per fact. */
export function summarizeCanaryTargets(targets: readonly BoardCanaryTarget[]) {
  const byCause = Object.fromEntries(BOARD_CANARY_CAUSES.map((cause) => [cause, 0])) as Record<
    BoardCanaryCause,
    number
  >
  let reached = 0
  let reachedWithinPass = 0
  for (const { outcome } of targets) {
    if (outcome.reached) {
      reached++
      if (outcome.seconds <= BOARD_CANARY_PASS_SECONDS) reachedWithinPass++
    } else byCause[outcome.cause]++
  }
  return { targets: targets.length, reached, reachedWithinPass, byCause }
}
