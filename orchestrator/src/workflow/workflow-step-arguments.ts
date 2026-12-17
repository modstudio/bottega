// concern: workflow step argument refusal
/** Refuses a step render when its selected modes still lack required arguments. */

import { missingWorkflowArguments } from './workflow-arguments.ts'
import type { WorkflowDefinition, WorkflowMode } from './workflow-definition.ts'

export function refuseMissingWorkflowStepArguments(
  definition: WorkflowDefinition,
  modes: WorkflowMode[],
  args: Record<string, string>,
  suffix = '',
): void {
  const missing = missingWorkflowArguments(definition, modes, args)
  if (missing.length)
    throw new Error(
      `missing required arguments: ${missing.map(({ name }) => name).join(', ')}${suffix}`,
    )
}
