// concern: route runtime eligibility
/** Keeps per-agent runtime readiness policy separate from the adapters that inspect the machine. */
import type { Agent } from '../agent/agents.ts'

export type AcpRuntimeGapPort = (opts?: { agentName?: string; agent?: Agent }) => string | null

export function applyRuntimeEligibility(
  eligible: boolean,
  currentWhy: string,
  agent: Agent,
  acpRuntimeGaps: AcpRuntimeGapPort,
  mcpWhy: string | null,
): { eligible: boolean; why: string } {
  if (!eligible) return { eligible, why: currentWhy }
  const acpWhy =
    agent.defaultTransport === 'acp' ? acpRuntimeGaps({ agentName: agent.name, agent }) : null
  const why = acpWhy ?? mcpWhy
  return why ? { eligible: false, why } : { eligible: true, why: currentWhy }
}
