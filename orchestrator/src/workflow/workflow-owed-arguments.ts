// concern: workflow owed arguments
/** Decides which missing workflow arguments a cursor still owes once a release cleared its claim. */

import type { CatalogueStep } from './step-catalogue-definition.ts'
import { missingWorkflowArguments } from './workflow-arguments.ts'
import type { CursorTrailEntry } from './workflow-cursor-trail.ts'
import type { WorkflowDefinition } from './workflow-definition.ts'
import type { ExpandedMode } from './workflow-step-sequences.ts'
import { workflowStepTemplates, workflowTemplatePlaceholders } from './workflow-template.ts'

/** Names of arguments whose most recent rebinding emptied them, as a release does. */
export function releasedArguments(trail: readonly CursorTrailEntry[]): string[] {
  const latest = new Map<string, string>()
  for (const entry of trail)
    if ('event' in entry && entry.event === 'argument-rebound')
      latest.set(entry.name, entry.newValue)
  return [...latest].filter(([, value]) => value === '').map(([name]) => name)
}

/**
 * Keeps the missing arguments the remaining steps or the opening still need. An argument whose
 * claim a release cleared is owed only while a remaining step names it as a placeholder.
 */
export function owedWorkflowArguments<Missing extends { name: string }>(
  missing: readonly Missing[],
  released: readonly string[],
  referenced: ReadonlySet<string>,
): Missing[] {
  return missing.filter(({ name }) => !released.includes(name) || referenced.has(name))
}

/** The placeholders named by every step from the given one onward in each listed mode. */
function remainingPlaceholders(
  catalogueSteps: readonly CatalogueStep[],
  modes: readonly ExpandedMode[],
  fromStep: string,
): Set<string> {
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
  return new Set(
    catalogueSteps
      .filter(({ slug }) => remaining.has(slug))
      .flatMap(workflowStepTemplates)
      .flatMap(({ template }) => workflowTemplatePlaceholders(template)),
  )
}

/** The arguments a step render still owes, given which claims a release cleared. */
export function owedStepArguments(input: {
  definition: WorkflowDefinition
  catalogueSteps: readonly CatalogueStep[]
  modes: readonly ExpandedMode[]
  stepSlug: string
  args: Record<string, string>
  released: readonly string[]
}): { name: string; description: string }[] {
  return owedWorkflowArguments(
    missingWorkflowArguments(
      input.definition,
      input.modes.map(({ mode }) => mode),
      input.args,
    ),
    input.released,
    remainingPlaceholders(input.catalogueSteps, input.modes, input.stepSlug),
  )
}
