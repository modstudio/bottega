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
  'change-built',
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
  /** Why this close could not establish change-built; absent when no branch was named at all. */
  changeBuiltCondition?: string
}

export function isApplyFindingsStep(step: StepRunObligation): boolean {
  return step.dispatchWaivedBy?.includes('no-accepted-findings') ?? false
}

type OutcomeWaiverEvidence = {
  task?: { statusCategory: string | null }
}

/** Waiver facts that the closing outcome and its evidence establish: no-ship needs the task read back as done. */
export function outcomeWaiverFacts(
  step: StepRunObligation | undefined,
  evidence: OutcomeWaiverEvidence,
): DispatchWaiverFact[] {
  if (step?.closeOutcome !== 'no-ship' || !step.dispatchWaivedBy?.includes('no-ship')) return []
  return evidence.task?.statusCategory === 'done' ? ['no-ship'] : []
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

/** A bound run that is still running or unjudged blocks the close, whatever waives dispatching. */
function openRunRefusal(runs: readonly WorkflowRunChainEvidence[]): string | null {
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

function standingFindingRefusal(input: WorkflowRunObligationInput): string {
  const cursor = workflowCursorNumberOption(input.cursorNumber ?? '<n>')
  const run = input.dispatchRuns?.[0]?.number ?? input.earlierStepRuns?.[0]?.number ?? '<run>'
  return (
    'dispatch obligation is unmet: an accepted finding still stands against the change the branch holds; ' +
    'commit the fix to the branch (directly, or ' +
    `\`${PLATFORM_SLUG} run continue --findings${cursor} ${run} "<message>"\`, which needs a measured review ` +
    'round; re-run the lenses if there is none), or for a deferred finding, or one from a review that ' +
    'recorded no change measurement, which no commit clears, ' +
    `\`${PLATFORM_SLUG} review amend <review-id> <finding> skipped --reason <why>\``
  )
}

function unbuiltChangeRefusal(input: WorkflowRunObligationInput, step: StepRunObligation): string {
  const cursor = workflowCursorNumberOption(input.cursorNumber ?? '<n>')
  const key = input.workflowKey || '<KEY>'
  const branch = '--arg branch=<branch> --arg worktree=<path>'
  // A step that may ship nothing closes a built change by handing it on; its workflow takes no branch.
  const close = step.dispatchWaivedBy?.includes('no-ship')
    ? `hand it on with \`${PLATFORM_SLUG} workflow handoff ship-task --mode <full|merge>${cursor} ` +
      `--task ${key} --arg key=${key} ${branch} --reason "build done"\`; a task that ships no change ` +
      'closes with `--outcome no-ship` once it reads back done'
    : `close with \`${PLATFORM_SLUG} workflow next${cursor} ${branch}\``
  return (
    `dispatch obligation is unmet: ${step.changeBuiltCondition ?? 'no task branch is named'}; ` +
    `commit the change on the task branch and ${close}, or dispatch a run with ` +
    `\`${PLATFORM_SLUG} run start ${step.jobs[0] ?? '<job>'} --key ${key} ...\` from this cursor`
  )
}

/** Waiver facts that are a step's proof: without the fact a bound run proves nothing. */
const stateProofRefusals: Partial<
  Record<
    DispatchWaiverFact,
    (input: WorkflowRunObligationInput, step: StepRunObligation) => string | null
  >
> = {
  'no-accepted-findings': (input) =>
    input.landedEarlierStepRuns?.length ? null : standingFindingRefusal(input),
  'change-built': unbuiltChangeRefusal,
}

function noRunRefusal(input: WorkflowRunObligationInput, step: StepRunObligation): string {
  return (
    `dispatch obligation is unmet: no ${step.jobs.join(' or ') || 'declared-job'} run was dispatched ` +
    `from this cursor at step ${step.slug}; dispatch one with ` +
    `\`${PLATFORM_SLUG} run start ${step.jobs[0] ?? '<job>'} --key ${input.workflowKey || '<KEY>'} ...\` from this cursor`
  )
}

export function dispatchObligationRefusal(input: WorkflowRunObligationInput): string | null {
  const step = input.step
  if (step?.dispatch !== 'required') return null
  if (input.selectedFloors.includes('descendants-closed')) return null
  const runs = input.dispatchRuns ?? []
  const open = openRunRefusal(runs)
  if (open) return open
  if ((step.dispatchWaivedBy ?? []).some((fact) => input.metWaiverFacts.includes(fact))) return null
  // A finished run proves no state: the worker may have applied no finding and changed nothing.
  const stateRefusal = step.dispatchWaivedBy?.map((fact) => stateProofRefusals[fact]).find(Boolean)
  if (stateRefusal) return stateRefusal(input, step)
  return runs.length ? null : noRunRefusal(input, step)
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
