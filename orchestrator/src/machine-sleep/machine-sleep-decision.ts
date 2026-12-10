// concern: machine sleep idle policy
/** Decides whether machine-wide facts permit sleep. Must not perform I/O. */

export const MACHINE_SLEEP_FACT_NAMES = [
  'live runs',
  'open questions',
  'capacity waits',
  'terminal sessions',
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
