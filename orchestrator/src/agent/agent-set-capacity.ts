// concern: agent-set-capacity
/** Gathers routing facts and applies the capacity-loss guard around an agent identity change. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal } from '../../../shared/refusal.ts'
import { JOBS } from '../jobs/jobs.ts'
import { RefusalError } from '../refusal-error.ts'
import { passRefusal } from '../refusal-override/refusal-override-pass.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import { candidates } from '../route/route.ts'
import { jobsLosingCapacityFromRouting } from './agent-capacity-loss.ts'
import {
  type AgentMutation,
  type AgentRow,
  agentIdentityChanged,
  agentRows,
  type CapacityLossAudit,
  setAgent,
} from './agent-registry.ts'

export type SetAgentCapacityResult = { row: AgentRow; capacityLossJobs: string[] }

export function setAgentWithCapacityGuard(
  name: string,
  input: AgentMutation,
): SetAgentCapacityResult {
  const current = agentRows().find((row) => row.name === name)
  if (!current) throw new Error(`unknown agent "${name}"`)
  const identityChanged = agentIdentityChanged(current, input)
  const routedByJob = identityChanged
    ? Object.fromEntries(Object.keys(JOBS).map((job) => [job, candidates(job)]))
    : {}
  const capacityLossJobs = jobsLosingCapacityFromRouting(identityChanged, name, routedByJob)
  if (capacityLossJobs.length && !passRefusal('agent.capacity-loss', { kind: 'agent', id: name })) {
    throw new RefusalError(
      refusal(
        'agent.capacity-loss',
        `refusing identity change for agent "${name}": it would leave these jobs with no agent eligible for automatic routing: ${capacityLossJobs.join(', ')}`,
        {
          kind: 'edit',
          text:
            'this check is conservative; explicit run-start requirements may reach additional agents\n' +
            `register the new identity as a separate agent row with ${PLATFORM_SLUG} agent add, ` +
            `probe it with ${PLATFORM_SLUG} agent probe, then disable or change the old row\n` +
            overrideRemedy('agent.capacity-loss').text,
        },
      ),
    )
  }
  const audit: CapacityLossAudit | undefined = capacityLossJobs.length
    ? { jobs: capacityLossJobs, at: new Date().toISOString() }
    : undefined
  return { row: setAgent(name, input, audit), capacityLossJobs }
}
