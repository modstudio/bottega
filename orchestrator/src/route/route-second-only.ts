// concern: second-only route admission
/** Pure admission for agents that take second review opinions only. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { Candidate } from './route-candidate.ts'

/**
 * Makes second-only agents ineligible unless a findings job excludes a first
 * reviewer's model or the agent was named. It also replaces a capacity reason,
 * so routing never waits for an agent it could not pick.
 */
export function excludeSecondOnly(
  candidates: Candidate[],
  agents: Readonly<Record<string, { secondOnly?: boolean }>>,
  dispatch: {
    explicitlyNamedAgent: string | undefined
    findingsJob: boolean
    /** Models the dispatch excludes because a first reviewer used them. */
    excludedModels: readonly string[] | undefined
  },
): void {
  const secondOpinion = Boolean(dispatch.excludedModels?.length)
  if (dispatch.findingsJob && secondOpinion) return
  for (const candidate of candidates) {
    if (!agents[candidate.agent]?.secondOnly) continue
    if (dispatch.explicitlyNamedAgent === candidate.agent) continue
    if (!candidate.eligible && !candidate.capacityBlocked) continue
    candidate.eligible = false
    candidate.capacityBlocked = false
    candidate.why = `set to take second reviews only; clear with ${PLATFORM_SLUG} agent set ${candidate.agent} --second-only false`
  }
}
