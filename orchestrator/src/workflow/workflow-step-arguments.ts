// concern: workflow step argument refusal
/** Refuses a step render when its selected modes still lack required arguments. */

export function refuseMissingWorkflowStepArguments(
  missing: readonly { name: string }[],
  suffix = '',
): void {
  if (missing.length)
    throw new Error(
      `missing required arguments: ${missing.map(({ name }) => name).join(', ')}${suffix}`,
    )
}
