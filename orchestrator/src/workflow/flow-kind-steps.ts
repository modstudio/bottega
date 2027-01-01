// concern: decide the entry step of a keyed workflow mode
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { Project } from '../project/project-read.ts'
import type { ClosedStep } from './workflow-cursor-trail.ts'
import { readPinnedStepCatalogue, showPinnedWorkflow } from './workflow-pinned-versions.ts'
import { composedStepPlan, recordedStepPlan, type StepPlan } from './workflow-step-plan.ts'
import { selectProjectSteps } from './workflow-step-selection.ts'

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
  workflowVersionId: string
  catalogueVersionId: string
  kind: string
  project: Project
  database: Database
  recorded?: StepPlan | null
}) {
  const { workflowVersionId, catalogueVersionId, kind, project, database, recorded } = input
  const workflow = showPinnedWorkflow(workflowVersionId, database)
  const explore = workflow.definition.modes.find(({ slug }) => slug === 'explore')
  const keyed = workflow.definition.modes.find(({ slug }) => slug === kind)
  if (!explore || !keyed) return undefined
  const catalogue = readPinnedStepCatalogue(catalogueVersionId, database).definition
  const effective = (mode: typeof keyed, stepPlan: StepPlan | null | undefined) => {
    const { selected, output } = selectProjectSteps({
      workflow: workflow.slug,
      mode,
      project,
      catalogue,
      selection: { stepPlan },
    })
    return { slug: mode.slug, steps: selected, offSteps: output.offSteps }
  }
  const explorePlan = effective(explore, recorded)
  // A legacy null plan ran every explore step. Keep those choices and apply current
  // settings to steps the flow has not seen.
  const keyedPlan = recorded === null ? composedStepPlan(explorePlan) : recorded
  const entry = firstOwnStep([explorePlan, effective(keyed, keyedPlan)], kind)!
  const { mode, ordinal } = entry
  const step = mode.steps[ordinal]
  if (!step)
    throw new Error(
      `workflow "${workflow.slug}" mode "${kind}" in project ${project.name} has no step of its own after the shared ones; turn a step on with ${PLATFORM_SLUG} project set ${project.name} --settings or fix the mode`,
    )
  return {
    step: mode.steps[0]!,
    ordinal,
    shared: mode.steps.slice(0, ordinal),
    stepPlan: recordedStepPlan(mode, recorded ? JSON.stringify(recorded) : null) ?? null,
    declaresKey: workflow.definition.arguments.some(({ name }) => name === 'key'),
  }
}

export function skippedForTask(step: Slug, ordinal: number, key: string, at: string): ClosedStep {
  const because = `task ${key} was given to the flow`
  return { n: ordinal + 1, slug: step.slug, note: `skipped: ${because}`, at, skipped: { because } }
}
