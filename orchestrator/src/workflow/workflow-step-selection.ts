// concern: workflows
/** Applies the step plan decision to a composition: project and catalogue facts in, steps out. */

import type { Project } from '../project/project-read.ts'
import type { AutonomyResolution, WorkflowAutonomyResolution } from './autonomy.ts'
import { compatibleCatalogueStep, type StepCatalogueDefinition } from './step-catalogue.ts'
import { decideStepPlan } from './workflow-step-plan.ts'
import {
  type ExpandedMode,
  type ExpandedWorkflowStep,
  expandWorkflowModeSteps,
  workflowStepSuccessor,
} from './workflow-step-sequences.ts'
import {
  resolveWorkflowStepExpectedStatus,
  resolveWorkflowStepFloors,
} from './workflow-template.ts'
import type { WorkflowSelection } from './workflow-version-selection.ts'

type Mode = Parameters<typeof expandWorkflowModeSteps>[0]

/** The mode's enabled steps, the ones left out, and any override that was ignored. */
export function selectProjectSteps(input: {
  workflow: string
  mode: { slug: string; steps: Mode } | undefined
  project: Pick<Project, 'name' | 'settings'>
  catalogue: StepCatalogueDefinition
  selection: WorkflowSelection
}) {
  const decision = decideStepPlan({
    workflow: input.workflow,
    mode: input.mode?.slug ?? '',
    project: input.project.name,
    entries: input.mode
      ? expandWorkflowModeSteps(input.mode.steps, input.catalogue.sequences ?? [])
      : [],
    catalogueSteps: input.catalogue.steps,
    settings: input.project.settings.steps,
    recorded: input.selection.stepPlan,
    previewOnly: input.selection.previewOnly,
  })
  return {
    entries: decision.entries,
    selected: decision.entries.map(({ slug }) =>
      compatibleCatalogueStep(input.catalogue.steps.find((step) => step.slug === slug)!),
    ),
    output: {
      ...(decision.offSteps.length ? { offSteps: decision.offSteps } : {}),
      ...(decision.notices.length ? { stepNotices: decision.notices } : {}),
    },
  }
}

export function composedSteps(
  selected: ReturnType<typeof compatibleCatalogueStep>[],
  entries: readonly ExpandedWorkflowStep[],
  resolve: (template: string) => string,
  autonomy: AutonomyResolution | WorkflowAutonomyResolution,
) {
  return selected.map((step, index) => ({
    ...step,
    n: index + 1,
    resolvedAutonomy: autonomy.steps[step.slug]!,
    floor: resolveWorkflowStepFloors(step, resolve),
    when: entries[index]?.when,
    deferrable: step.deferrable ?? [],
    expectedStatus: resolveWorkflowStepExpectedStatus(step, resolve),
    requirePullRequest: Boolean(step.requirePullRequest),
    operatorRuling: Boolean(step.operatorRuling),
  }))
}

type ServedStep = {
  stepSlug: string
  project: Pick<Project, 'name' | 'settings'>
  catalogue: StepCatalogueDefinition
  selection: WorkflowSelection
}

function offStepSlugs(input: ServedStep): ReadonlySet<string> {
  return new Set(
    decideStepPlan({
      workflow: '',
      mode: '',
      project: input.project.name,
      entries: input.catalogue.steps.map(({ slug }) => ({ slug })),
      catalogueSteps: input.catalogue.steps,
      settings: input.project.settings.steps,
      recorded: input.selection.stepPlan,
      previewOnly: true,
    }).offSteps.map(({ slug }) => slug),
  )
}

/** Asking for a step the project leaves out is refused. */
export function refuseOffStep(input: ServedStep): void {
  if (!input.selection.previewOnly && offStepSlugs(input).has(input.stepSlug))
    throw new Error(
      `workflow step "${input.stepSlug}" is off for this project (${input.project.name})`,
    )
}

/** The modes a single served step is read against, with the project's off steps removed. */
function enabledModes(
  input: ServedStep & {
    selectedMode: ExpandedMode | undefined
    containingModes: ExpandedMode[]
  },
) {
  const off = offStepSlugs(input)
  const enabled = (entry: ExpandedMode): ExpandedMode => ({
    mode: entry.mode,
    steps: entry.steps.filter(({ slug }) => !off.has(slug)),
  })
  return {
    selectedMode: input.selectedMode && enabled(input.selectedMode),
    containingModes: input.containingModes.map(enabled),
  }
}

/** The step that follows a served one, among the steps the project runs. */
export function enabledSuccessor(input: Parameters<typeof enabledModes>[0]) {
  const modes = enabledModes(input)
  return workflowStepSuccessor(
    input.stepSlug,
    input.catalogue.steps,
    modes.selectedMode,
    modes.containingModes,
  )
}
