// concern: run claim boundary decisions
/** Small pure decisions applied at the edges of the run claim coordinator. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { sessionId } from '../database/db.ts'
import { job, jobBoundInstruction } from '../jobs/jobs.ts'
import { HARNESS_AGENT } from './run-executor.ts'

export function requiredOwnerSession(
  name: string,
  opts: { ownerSession?: string | null; resume?: { sessionId: string | null } },
  source: string,
): string | null {
  const owner = source === 'retained' ? opts.resume!.sessionId : (opts.ownerSession ?? sessionId())
  if (name === HARNESS_AGENT && !owner)
    throw new Error(
      `a harness run requires an owning agent session; remedy: run ${PLATFORM_SLUG} run start from an agent session`,
    )
  return owner
}

export function bindRunBound(
  prompt: string,
  firstTurn: boolean,
  jobName: string,
  timeoutMs: number,
  scratchDir: string,
): string {
  if (!firstTurn) return prompt
  const boundLine = `\n\n${jobBoundInstruction(job(jobName), timeoutMs, scratchDir)}`
  const split = prompt.lastIndexOf('\n---\n')
  return split >= 0 ? prompt.slice(0, split) + boundLine + prompt.slice(split) : prompt + boundLine
}
