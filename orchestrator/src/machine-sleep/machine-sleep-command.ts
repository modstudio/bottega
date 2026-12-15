// concern: machine sleep command service
/** Evaluates a dry-run sleep verdict without importing or calling a provider client. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type MachineConfigKey,
  readMachineFileValue,
  readMachineValue,
} from '../../../shared/machine-config.ts'
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  gatherMachineSleepFacts,
  readMachineSleepLastBusy,
  writeMachineSleepLastBusy,
} from './machine-sleep-adapters.ts'
import { requireValidSnapshotRetention } from './machine-sleep-config.ts'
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

export async function machineSleepEvaluation(
  dependencies: MachineSleepCommandDependencies = defaults,
): Promise<{ facts: MachineSleepFact[]; verdict: MachineSleepVerdict }> {
  const provider = dependencies.readFileValue('machine.sleep.provider')
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw new RefusalError(
      refusal(
        'machine-sleep.provider-unset',
        'refusing machine sleep: machine.sleep.provider is not set',
        {
          kind: 'command',
          argv: [PLATFORM_SLUG, 'config', 'set', '--machine', 'machine.sleep.provider', 'hetzner'],
        },
      ),
    )
  }
  requireValidSnapshotRetention(Number(dependencies.readValue('machine.sleep.keep_snapshots')))
  const nowMs = dependencies.now()
  const idleMinutes = Number(dependencies.readValue('machine.sleep.idle_minutes'))
  const facts = await dependencies.gatherFacts(nowMs, idleMinutes)
  const observedStamp = dependencies.readLastBusy()
  if (observedStamp === 'unreadable') {
    return {
      facts,
      verdict: decideMachineSleep({ facts, lastBusyAtMs: 'unreadable', nowMs, idleMinutes }),
    }
  }
  const hasActivity = facts.some((fact) => fact.state === 'active')
  let lastBusyAtMs: number | 'unreadable' = observedStamp ?? nowMs
  if (observedStamp === null || hasActivity) {
    lastBusyAtMs = dependencies.writeLastBusy(nowMs) ? nowMs : 'unreadable'
  }
  return { facts, verdict: decideMachineSleep({ facts, lastBusyAtMs, nowMs, idleMinutes }) }
}

function formatMachineSleepVerdict(verdict: MachineSleepVerdict): string {
  return `${verdict.verdict}: ${verdict.reason}`
}

export function formatMachineSleepReport(
  facts: readonly MachineSleepFact[],
  verdict: MachineSleepVerdict,
): string {
  const lines = facts.map(
    (fact) => `${fact.name}: ${fact.state}${fact.detail ? ` (${fact.detail})` : ''}`,
  )
  if (verdict.verdict === 'keep') {
    const deciding = facts.find((fact) => fact.name === verdict.fact)
    if (deciding?.ids?.length) lines.push(`deciding ids: ${deciding.ids.join(', ')}`)
  }
  lines.push(formatMachineSleepVerdict(verdict))
  return lines.join('\n')
}
