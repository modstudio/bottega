// concern: machine sleep idle policy
/** Decides whether machine-wide facts permit sleep. Must not perform I/O. */

export const MACHINE_SLEEP_FACT_NAMES = [
  'live runs',
  'capacity waits',
  'architect presence',
] as const

export type MachineSleepFactName = (typeof MACHINE_SLEEP_FACT_NAMES)[number]

export type MachineSleepFact = {
  name: MachineSleepFactName
  state: 'clear' | 'active' | 'unreadable'
  detail?: string
  ids?: string[]
}

export type MachineSleepVerdict =
  | { verdict: 'sleep'; reason: string }
  | { verdict: 'keep'; fact: MachineSleepFactName | 'idle window'; reason: string }
  | { verdict: 'report'; fact: MachineSleepFactName | 'last-busy stamp'; reason: string }

export type MachineSleepFailureStreak = { count: number; error: string; at: string }

export type MachineSleepStreakEvent =
  | { kind: 'failure'; error: string; at: string }
  | { kind: 'keep' }
  | { kind: 'deleted' }

export function nextMachineSleepStreak(
  previous: MachineSleepFailureStreak | null,
  event: MachineSleepStreakEvent,
): MachineSleepFailureStreak | null {
  if (event.kind === 'deleted') return null
  if (event.kind === 'keep') return previous
  return { count: (previous?.count ?? 0) + 1, error: event.error, at: event.at }
}

export function decideMachineSleep(input: {
  facts: readonly MachineSleepFact[]
  lastBusyAtMs: number | 'unreadable'
  nowMs: number
  idleMinutes: number
}): MachineSleepVerdict {
  const unreadable = input.facts.find((fact) => fact.state === 'unreadable')
  if (unreadable) {
    return {
      verdict: 'report',
      fact: unreadable.name,
      reason: unreadable.detail ?? `${unreadable.name} could not be read`,
    }
  }
  if (input.lastBusyAtMs === 'unreadable') {
    return {
      verdict: 'report',
      fact: 'last-busy stamp',
      reason: 'the machine sleep last-busy stamp could not be read or written',
    }
  }
  const active = input.facts.find((fact) => fact.state === 'active')
  if (active) {
    return {
      verdict: 'keep',
      fact: active.name,
      reason: active.detail ?? `${active.name} are active`,
    }
  }
  const idleMs = input.idleMinutes * 60_000
  const idleForMs = input.nowMs - input.lastBusyAtMs
  if (idleForMs < idleMs) {
    return {
      verdict: 'keep',
      fact: 'idle window',
      reason: `all activity is clear, but the machine has been idle for ${Math.max(0, Math.floor(idleForMs / 60_000))} of ${input.idleMinutes} minutes`,
    }
  }
  return {
    verdict: 'sleep',
    reason: `all activity is clear and the machine has been idle for at least ${input.idleMinutes} minutes`,
  }
}

export type SleepRegistryEntry = {
  sessionId: string
  status: 'busy' | 'waiting' | 'idle' | null
  statusUpdatedAt: number | null
}

/**
 * Busy, unregistered and unknown-state sessions count. Waiting and idle sessions count
 * when their status changed within the idle window. Waiting also counts when its time is unknown.
 * A session with several entries, such as one left by a closed process, counts when any entry does.
 */
export function sessionsKeepingAwake(input: {
  presenceIds: readonly string[]
  registry: readonly SleepRegistryEntry[]
  nowMs: number
  idleMinutes: number
}): string[] {
  const cutoff = input.nowMs - input.idleMinutes * 60_000
  return input.presenceIds.filter((id) => {
    const entries = input.registry.filter((entry) => entry.sessionId === id)
    return entries.length === 0 || entries.some((entry) => entryKeepsAwake(entry, cutoff))
  })
}

function entryKeepsAwake(entry: SleepRegistryEntry, cutoff: number): boolean {
  if (entry.status !== 'idle' && entry.status !== 'waiting') return true
  if (entry.statusUpdatedAt === null) return entry.status === 'waiting'
  return entry.statusUpdatedAt >= cutoff
}
