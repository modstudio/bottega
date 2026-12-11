// concern: settings machine apply runtime
/** Supplies live agent-registry facts to machine settings application. */

import { agentRows } from '../agent/agent-registry.ts'
import { neededHarnesses } from '../setup/harness-install-prerequisites.ts'
import { applyMachineSettings } from './settings-machine-apply.ts'

export function currentInUseHarnesses(): string[] {
  return neededHarnesses(agentRows()).map(({ harness }) => harness)
}

export function applyCurrentMachineSettings(input: { check: boolean }) {
  return applyMachineSettings(input, {
    inUseHarnesses: currentInUseHarnesses,
  })
}
