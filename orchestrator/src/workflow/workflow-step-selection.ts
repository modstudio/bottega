// concern: workflows
/** Applies the step plan decision to a composition: project and catalogue facts in, steps out. */

import type { Project } from '../project/project-read.ts'
import type { AutonomyResolution, WorkflowAutonomyResolution } from './autonomy.ts'
import { compatibleCatalogueStep, type StepCatalogueDefinition } from './step-catalogue.ts'
import type { CatalogueStep } from './step-catalogue-definition.ts'
import type { WorkflowDefinition } from './workflow-definition.ts'
import { cursorClosingStep, cursorStepBody, servedOutcomeFields } from './workflow-flow-close.ts'
import { decideStepPlan, offStepRefusal } from './workflow-step-plan.ts'
import {
  type ExpandedMode,
  type ExpandedWorkflowStep,
  expandWorkflowModeSteps,
  workflowStepSuccessor,
} from './workflow-step-sequences.ts'
import {
  keylessTrackerActionMetadata,
  resolveWorkflowStepExpectedStatus,
  resolveWorkflowStepFloors,
  resolveWorkflowStepTemplates,
  resolveWorkflowTemplate,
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
    endsAt: entries[index]?.endsAt,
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
    throw new Error(offStepRefusal(input.project.name, input.stepSlug))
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

export function renderedStepDetails(input: {
  step: CatalogueStep
  definition: WorkflowDefinition
  project: string
  args: Record<string, string>
  facts: ReturnType<
    typeof import('./workflow-project-facts.ts').resolveWorkflowProjectFacts
  >['facts']
  flow: WorkflowSelection['flowClosed']
  entry?: ExpandedWorkflowStep
}) {
  const { step, definition, project, args, facts, flow, entry } = input
  const keylessTrackerActionPaths = new Set<string>()
  const resolved = cursorClosingStep(step, !!flow, flow ?? [], undefined, facts)
  const templates = resolveWorkflowStepTemplates(resolved, (template) =>
    resolveWorkflowTemplate(
      template,
      { project, ...args, ...facts },
      {
        argumentNames: new Set(definition.arguments.map(({ name }) => name)),
        project,
        key: args.key,
        onKeylessTrackerAction: (path) => keylessTrackerActionPaths.add(path),
      },
    ),
  )
  return {
    ...resolved,
    ...servedOutcomeFields(step, flow, entry?.endsAt),
    floor: templates.floor,
    expectedStatus: templates.expectedStatus,
    commandEvidence: step.commandEvidence,
    body: cursorStepBody(templates.body, flow),
    ...keylessTrackerActionMetadata(keylessTrackerActionPaths),
  }
}
