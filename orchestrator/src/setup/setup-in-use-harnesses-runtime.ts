// concern: setup-in-use-harnesses-runtime
/** Supplies the setup-owned live answer for harnesses in use on this machine. */

import { agentRows } from '../agent/agent-registry.ts'
import { neededHarnesses } from './harness-install-prerequisites.ts'
import { HARNESS_MCP_CATALOGUE } from './setup-mcp.ts'

export function currentInUseHarnesses(): string[] {
  return neededHarnesses(agentRows()).map(({ harness }) => harness)
}

/** Supplies the setup-owned live answer for installed MCP-capable harnesses. */
export function currentInstalledMcpHarnesses(): ReadonlySet<string> {
  return new Set(Object.keys(HARNESS_MCP_CATALOGUE).filter((harness) => Bun.which(harness)))
}
