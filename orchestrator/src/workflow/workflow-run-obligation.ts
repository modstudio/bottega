// concern: workflow run obligation
/** Decides dispatch and judging obligations from already gathered run-chain facts. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { workflowCursorNumberOption } from './workflow-cursor-format.ts'

export type WorkflowRunChainEvidence = {
  number: number
  job: string
  terminal: boolean
  needsVerdict: boolean
}

export type EarlierStepRunEvidence = { number: number; stepSlug: string }
export type LandedEarlierStepRunEvidence = EarlierStepRunEvidence & { prNumber: number }

export const dispatchWaiverFacts = [
  'no-lens-owed',
  'no-accepted-findings',
  'architect-fix',
  'no-ship',
] as const
export type DispatchWaiverFact = (typeof dispatchWaiverFacts)[number]

export type StepRunObligation = {
  slug: string
  jobs: string[]
  dispatch?: 'required'
  dispatchWaivedBy?: DispatchWaiverFact[]
  judges?: string[]
  /** The outcome this close names, when it names one; outcome-bound waivers read it. */
  closeOutcome?: string
}

export function isApplyFindingsStep(step: StepRunObligation): boolean {
  return step.dispatchWaivedBy?.includes('no-accepted-findings') ?? false
}

type OutcomeWaiverEvidence = {
  task?: { statusCategory: string | null }
  artifacts?: readonly { artifact: { ref: string; exists: boolean } }[]
}

/**
 * Waiver facts that the closing outcome and its evidence establish. architect-fix needs a recorded
 * review read (already validated at the branch tip when it was resolved); no-ship needs the task
 * read back as done.
 */
export function outcomeWaiverFacts(
  step: StepRunObligation | undefined,
  evidence: OutcomeWaiverEvidence,
): DispatchWaiverFact[] {
  const outcome = step?.closeOutcome
  if (outcome !== 'architect-fix' && outcome !== 'no-ship') return []
  if (!step?.dispatchWaivedBy?.includes(outcome)) return []
  if (outcome === 'no-ship') return evidence.task?.statusCategory === 'done' ? [outcome] : []
  const read = (evidence.artifacts ?? []).some(
    ({ artifact }) => artifact.exists && artifact.ref.startsWith('review-read:'),
  )
  return read ? [outcome] : []
}

export type WorkflowRunObligationInput = {
  workflowKey?: string
  cursorNumber?: number
  selectedFloors: string[]
  metWaiverFacts: DispatchWaiverFact[]
  step?: StepRunObligation
  dispatchRuns?: WorkflowRunChainEvidence[]
  earlierStepRuns?: EarlierStepRunEvidence[]
  landedEarlierStepRuns?: LandedEarlierStepRunEvidence[]
  judgedRuns?: WorkflowRunChainEvidence[]
}

function scoreRemedy(runs: readonly Pick<WorkflowRunChainEvidence, 'number'>[]): string {
  return runs.map((run) => `\`${PLATFORM_SLUG} score ${run.number} ...\``).join(', ')
}

export function dispatchObligationRefusal(input: WorkflowRunObligationInput): string | null {
  const step = input.step
  if (step?.dispatch !== 'required') return null
  if (input.selectedFloors.includes('descendants-closed')) return null
  if ((step.dispatchWaivedBy ?? []).some((fact) => input.metWaiverFacts.includes(fact))) return null
  const runs = input.dispatchRuns ?? []
  if (!runs.length) {
    if (isApplyFindingsStep(step) && (input.landedEarlierStepRuns?.length ?? 0) > 0) return null
    const job = step.jobs[0] ?? '<job>'
    const earlier = input.earlierStepRuns ?? []
    if (isApplyFindingsStep(step) && earlier.length) {
      const cursor = workflowCursorNumberOption(input.cursorNumber ?? '<n>')
      const chainSummary = earlier
        .map(
          (run) =>
            `chain ${run.number} was bound at step ${run.stepSlug} before this step activated, so it is not credited here`,
        )
        .join('; ')
      return (
        `dispatch obligation is unmet: no ${step.jobs.join(' or ') || 'declared-job'} run is bound ` +
        `to this cursor at step ${step.slug}; ${chainSummary}. ` +
        `A finding applied before triage needs a confirmation turn at this step; ` +
        `run \`${PLATFORM_SLUG} run continue --findings${cursor} ${earlier[0]!.number} "<message>"\`; ` +
        `once the continuation finishes and its chain is scored with ${scoreRemedy([earlier[0]!])}, ` +
        `the obligation is met`
      )
    }
    return (
      `dispatch obligation is unmet: no ${step.jobs.join(' or ') || 'declared-job'} run was dispatched ` +
      `from this cursor at step ${step.slug}; dispatch one with ` +
      `\`${PLATFORM_SLUG} run start ${job} --key ${input.workflowKey || '<KEY>'} ...\` from this cursor`
    )
  }
  const running = runs.filter((run) => !run.terminal)
  if (running.length)
    return (
      `dispatch obligation is unmet: run ${running.map((run) => run.number).join(', ')} ` +
      `${running.length === 1 ? 'is' : 'are'} not terminal; wait for each dispatched chain to finish, then score it`
    )
  const unscored = runs.filter((run) => run.job !== 'review-lens' && run.needsVerdict)
  if (!unscored.length) return null
  return (
    `dispatch obligation is unmet: run ${unscored.map((run) => run.number).join(', ')} ` +
    `${unscored.length === 1 ? 'still needs' : 'still need'} a verdict; score each chain with ${scoreRemedy(unscored)}`
  )
}

export function judgingObligationRefusal(input: WorkflowRunObligationInput): string | null {
  const judges = input.step?.judges
  if (!judges?.length) return null
  const unscored = (input.judgedRuns ?? []).filter((run) => run.needsVerdict)
  if (!unscored.length) return null
  return (
    `judging obligation is unmet: ${judges.join(' or ')} run ` +
    `${unscored.map((run) => run.number).join(', ')} ${unscored.length === 1 ? 'is' : 'are'} unscored; ` +
    `score each chain with ${scoreRemedy(unscored)}`
  )
}
