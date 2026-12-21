// concern: workflow owed arguments
/** Decides which missing workflow arguments a cursor still owes once a release cleared its claim. */

import type { CatalogueStep } from './step-catalogue-definition.ts'
import { missingWorkflowArguments } from './workflow-arguments.ts'
import type { CursorTrailEntry } from './workflow-cursor-trail.ts'
import type { WorkflowDefinition } from './workflow-definition.ts'
import type { ExpandedMode } from './workflow-step-sequences.ts'

/** Names of rebind arguments whose most recent rebinding emptied them, as a release does. */
export function releasedRebindArguments(trail: readonly CursorTrailEntry[]): string[] {
  const latest = new Map<string, string>()
  for (const entry of trail)
    if ('event' in entry && entry.event === 'argument-rebound')
      latest.set(entry.name, entry.newValue)
  return [...latest].filter(([, value]) => value === '').map(([name]) => name)
}

const referencesArgument = (texts: readonly string[], name: string): boolean =>
  texts.some((text) => text.includes(`{{${name}}}`))

/**
 * Keeps the missing arguments the remaining steps or the opening still need. A rebind argument whose
 * claim a release cleared is owed only while a remaining step's text or floor names it.
 */
export function owedWorkflowArguments<Missing extends { name: string }>(
  definition: Pick<WorkflowDefinition, 'arguments'>,
  missing: readonly Missing[],
  released: readonly string[],
  remainingStepTexts: readonly string[],
): Missing[] {
  const rebind = new Set(
    definition.arguments.filter((argument) => argument.rebind).map(({ name }) => name),
  )
  return missing.filter(
    ({ name }) =>
      !(rebind.has(name) && released.includes(name)) ||
      referencesArgument(remainingStepTexts, name),
  )
}

/** The templated text of every step from the given one onward in each listed mode. */
function remainingStepTexts(
  catalogueSteps: readonly Pick<CatalogueStep, 'slug' | 'body' | 'floor' | 'expectedStatus'>[],
  modes: readonly ExpandedMode[],
  fromStep: string,
): string[] {
  const remaining = new Set(
    modes.flatMap(({ steps }) =>
      steps
        .slice(
          Math.max(
            0,
            steps.findIndex((entry) => entry.slug === fromStep),
          ),
        )
        .map(({ slug }) => slug),
    ),
  )
  return catalogueSteps
    .filter(({ slug }) => remaining.has(slug))
    .flatMap((step) => [step.body, ...step.floor, ...[step.expectedStatus ?? []].flat()])
}

/** The arguments a step render still owes, given which rebind claims a release cleared. */
export function owedStepArguments(input: {
  definition: WorkflowDefinition
  catalogueSteps: readonly CatalogueStep[]
  modes: readonly ExpandedMode[]
  stepSlug: string
  args: Record<string, string>
  released: readonly string[]
}): { name: string; description: string }[] {
  return owedWorkflowArguments(
    input.definition,
    missingWorkflowArguments(
      input.definition,
      input.modes.map(({ mode }) => mode),
      input.args,
    ),
    input.released,
    remainingStepTexts(input.catalogueSteps, input.modes, input.stepSlug),
  )
}
