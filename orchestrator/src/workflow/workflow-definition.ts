// concern: workflows
/** The stored workflow definition shared by lifecycle and rendering modules. */

import type { AutonomyPreset } from './autonomy.ts'

export type WorkflowStepCondition = { step: string; outcome: string[] }
export type WorkflowStepWhen = WorkflowStepCondition | readonly WorkflowStepCondition[]

export const workflowStepConditions = (when: WorkflowStepWhen): readonly WorkflowStepCondition[] =>
  'step' in when ? [when] : when

export const workflowStepConditionText = (when: WorkflowStepWhen): string =>
  workflowStepConditions(when)
    .map((condition) => `${condition.step} is ${condition.outcome.join(' or ')}`)
    .join(' or ')

export type WorkflowModeStep =
  | string
  | { sequence: string; omit?: string[] }
  | WorkflowModeStepEntry

export type WorkflowModeStepEntry = { step: string } & (
  | { when: WorkflowStepWhen; endsAt?: Record<string, string> }
  | { when?: never; endsAt: Record<string, string> }
)

type WorkflowArgument = {
  name: string
  required: boolean
  description: string
  rebind?: boolean
}

export type WorkflowMode = {
  slug: string
  title: string
  default?: boolean
  entry?: string
  requires?: string[]
  steps: WorkflowModeStep[]
}

export type WorkflowDefinition = {
  title: string
  description: string
  defaultPreset?: AutonomyPreset
  arguments: WorkflowArgument[]
  modes: WorkflowMode[]
}

export function workflowsAfterReplacement<Definition>(
  rows: readonly { slug: string; definition: string }[],
  incomingSlug: string,
  incomingDefinition: Definition,
): { slug: string; definition: string }[] {
  const definition = JSON.stringify(incomingDefinition)
  if (!rows.some((row) => row.slug === incomingSlug))
    return [...rows, { slug: incomingSlug, definition }]
  return rows.map((row) => (row.slug === incomingSlug ? { slug: incomingSlug, definition } : row))
}
