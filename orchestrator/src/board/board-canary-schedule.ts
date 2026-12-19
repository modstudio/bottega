// concern: board-canary-schedule
/** Purely decides whether a scheduled board canary is due. Must not read a clock, database or environment. */

export type BoardCanaryScheduleFacts = {
  /** The `board.canary` machine setting. */
  enabled: boolean
  /** The `board.canary_interval_minutes` machine setting. */
  intervalMinutes: number
  /** Epoch milliseconds of the newest canary on the board; null when there is none. */
  lastCanaryAt: number | null
  now: number
}

/** A canary is due when scheduling is on and no canary exists or the interval has elapsed since the newest. */
export function boardCanaryDue(facts: BoardCanaryScheduleFacts): boolean {
  if (!facts.enabled) return false
  if (facts.lastCanaryAt === null) return true
  return facts.now - facts.lastCanaryAt >= facts.intervalMinutes * 60_000
}
