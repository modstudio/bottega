// concern: decide which cursor may hold a flow workflow and where its keyed mode starts
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { LIFECYCLE_FLOW_KINDS } from '../../../shared/lifecycle-contract.ts'
import type { Project } from '../project/project-read.ts'
import type { StepCatalogueDefinition } from './step-catalogue-definition.ts'
import { type ClosedStep, skippedClosedStep } from './workflow-cursor-trail.ts'
import { forwardAdvance } from './workflow-cursor-transition.ts'
import type { WorkflowDefinition } from './workflow-definition.ts'
import {
  composedStepPlan,
  recordedStepPlan,
  type StepPlan,
  stepSettingCommand,
} from './workflow-step-plan.ts'
import { selectProjectSteps } from './workflow-step-selection.ts'

export function isFlowDefinition({ modes }: WorkflowDefinition): boolean {
  return (
    modes.some(({ slug }) => slug === 'explore') &&
    modes.some(({ slug }) => LIFECYCLE_FLOW_KINDS.some((kind) => kind === slug))
  )
}

export function refuseLegacyFlowDefinition(
  composition: { flowOnly: boolean; project: string; workflow: { slug: string } },
  trial: boolean,
) {
  if (!composition.flowOnly) return
  const { workflow, project } = composition
  const remedy = trial
    ? `open a flow with ${PLATFORM_SLUG} workflow compose ${workflow.slug} --project ${project}`
    : `project ${project} does not open flows; use ${PLATFORM_SLUG} workflow compose with explore, plan-task, fix-defect, ship-task, or operate`
  throw new Error(`workflow ${workflow.slug} runs only as a flow; ${remedy}`)
}

type Slug = { slug: string }
type Mode<Step> = { slug: string; steps: readonly Step[] }

function firstOwnStep<Step extends Slug>(modes: readonly Mode<Step>[], kind: string) {
  const explore = modes.find(({ slug }) => slug === 'explore')
  const mode = modes.find(({ slug }) => slug === kind)
  if (!explore || !mode) return undefined
  let ordinal = 0
  while (ordinal < mode.steps.length && mode.steps[ordinal]!.slug === explore.steps[ordinal]?.slug)
    ordinal += 1
  return { mode, ordinal }
}

export function flowKindEntry(input: {
  workflow: { slug: string; definition: WorkflowDefinition }
  catalogue: StepCatalogueDefinition
  kind: string
  project: Project
  recorded?: StepPlan | null
}) {
  const { workflow, catalogue, kind, project, recorded } = input
  const explore = workflow.definition.modes.find(({ slug }) => slug === 'explore')
  const keyed = workflow.definition.modes.find(({ slug }) => slug === kind)
  if (!explore || !keyed) return undefined
  const effective = (
    mode: typeof keyed,
    stepPlan: StepPlan | null | undefined,
    previewOnly = false,
  ) => {
    const { entries, selected, output } = selectProjectSteps({
      workflow: workflow.slug,
      mode,
      project,
      catalogue,
      selection: { stepPlan, previewOnly },
    })
    return { slug: mode.slug, steps: selected, entries, offSteps: output.offSteps }
  }
  const explorePlan = effective(explore, recorded, true)
  // A legacy null plan ran every explore step. Keep those choices and apply current
  // settings to steps the flow has not seen.
  const keyedPlan = recorded === null ? composedStepPlan(explorePlan) : recorded
  const mode = effective(keyed, keyedPlan)
  const { ordinal } = firstOwnStep([explorePlan, mode], kind)!
  return {
    mode,
    ordinal,
    workflow: workflow.slug,
    project: project.name,
    shared: mode.steps.slice(0, ordinal),
    stepPlan: recordedStepPlan(mode, recorded ? JSON.stringify(recorded) : null) ?? null,
  }
}

export function advanceKindEntry(
  entry: NonNullable<ReturnType<typeof flowKindEntry>>,
  closed: readonly ClosedStep[],
) {
  const { mode, ordinal: firstOwn, workflow, project } = entry
  const { ordinal, skipped } = forwardAdvance(mode.entries, closed, firstOwn)
  if (ordinal === null) {
    const off = mode.offSteps?.[0]
    const remedy = off
      ? `turn a step on with: ${stepSettingCommand(project, off.slug, 'on')}`
      : `add a step to mode "${mode.slug}"`
    throw new Error(
      `workflow "${workflow}" mode "${mode.slug}" in project ${project} has no step of its own after the shared ones; ${remedy}`,
    )
  }
  return { step: mode.steps[ordinal]!, skipped }
}

export function kindEntrySkips(
  shared: readonly Slug[],
  advance: ReturnType<typeof advanceKindEntry>,
  key: string,
  at: string,
  closed: readonly ClosedStep[] = [],
  open?: { slug: string; ordinal: number },
  because = `task ${key} was given to the flow`,
): ClosedStep[] {
  const closedSlugs = new Set(closed.map(({ slug }) => slug))
  const reason = { because }
  const skipped = shared.flatMap(({ slug }, ordinal) =>
    slug === open?.slug || !closedSlugs.has(slug)
      ? [skippedClosedStep(slug, ordinal, at, reason)]
      : [],
  )
  if (open && !shared.some(({ slug }) => slug === open.slug))
    skipped.push(skippedClosedStep(open.slug, open.ordinal, at, reason))
  return [
    ...skipped,
    ...advance.skipped.map(({ step, ordinal, reason }) =>
      skippedClosedStep(step.slug, ordinal, at, reason),
    ),
  ]
}
