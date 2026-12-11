// concern: setup-in-use-harnesses-runtime
/** Supplies the setup-owned live answer for harnesses in use on this machine. */

import { agentRows } from '../agent/agent-registry.ts'
import { neededHarnesses } from './harness-install-prerequisites.ts'

export function currentInUseHarnesses(): string[] {
  return neededHarnesses(agentRows()).map(({ harness }) => harness)
}
