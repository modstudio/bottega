// concern: machine sleep command service
/** Evaluates a dry-run sleep verdict without importing or calling a provider client. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type MachineConfigKey,
  readMachineFileValue,
  readMachineValue,
} from '../../../shared/machine-config.ts'
import {
  gatherMachineSleepFacts,
  readMachineSleepLastBusy,
  writeMachineSleepLastBusy,
} from './machine-sleep-adapters.ts'
import {
  decideMachineSleep,
  type MachineSleepFact,
  type MachineSleepVerdict,
} from './machine-sleep-decision.ts'

export type MachineSleepCommandDependencies = {
  readFileValue: (key: MachineConfigKey) => string | number | undefined
  readValue: typeof readMachineValue
  gatherFacts: (nowMs: number, idleMinutes: number) => Promise<MachineSleepFact[]>
  readLastBusy: () => number | null | 'unreadable'
  writeLastBusy: (atMs: number) => boolean
  now: () => number
}

const defaults: MachineSleepCommandDependencies = {
  readFileValue: (key) => readMachineFileValue(key),
  readValue: readMachineValue,
  gatherFacts: (nowMs, idleMinutes) => gatherMachineSleepFacts(undefined, nowMs, idleMinutes),
  readLastBusy: () => readMachineSleepLastBusy(),
  writeLastBusy: (atMs) => writeMachineSleepLastBusy(atMs),
  now: Date.now,
}

export async function machineSleepDryRun(
  dependencies: MachineSleepCommandDependencies = defaults,
): Promise<MachineSleepVerdict> {
  const provider = dependencies.readFileValue('machine.sleep.provider')
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw new Error(
      `refusing machine sleep: machine.sleep.provider is not set; set it with \`${PLATFORM_SLUG} machine config set --machine machine.sleep.provider hetzner\``,
    )
  }
  const nowMs = dependencies.now()
  const idleMinutes = Number(dependencies.readValue('machine.sleep.idle_minutes'))
  const facts = await dependencies.gatherFacts(nowMs, idleMinutes)
  const observedStamp = dependencies.readLastBusy()
  if (observedStamp === 'unreadable') {
    return decideMachineSleep({ facts, lastBusyAtMs: 'unreadable', nowMs, idleMinutes })
  }
  const hasActivity = facts.some((fact) => fact.state === 'active')
  let lastBusyAtMs: number | 'unreadable' = observedStamp ?? nowMs
  if (observedStamp === null || hasActivity) {
    lastBusyAtMs = dependencies.writeLastBusy(nowMs) ? nowMs : 'unreadable'
  }
  return decideMachineSleep({ facts, lastBusyAtMs, nowMs, idleMinutes })
}

export function formatMachineSleepVerdict(verdict: MachineSleepVerdict): string {
  return `${verdict.verdict}: ${verdict.reason}`
}
