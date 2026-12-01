// concern: project-repository-decision
/** Decides the repository setting from a checkout origin without reading git or the register. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'

export function recordedProjectRepository(input: {
  project: string
  declared: string | undefined
  current: string | null
}): string | null {
  if (!input.current) return input.declared ?? null
  if (input.declared && input.declared.toLowerCase() !== input.current) {
    throw new Error(
      renderRefusal(
        refusal(
          'project.repository-mismatch',
          `${input.project}: declared repository ${input.declared} differs from checkout origin ${input.current}`,
          {
            kind: 'command',
            argv: [
              PLATFORM_SLUG,
              'project',
              'set',
              input.project,
              '--settings',
              `'{"repository":"${input.current}"}'`,
            ],
          },
        ),
      ),
    )
  }
  return input.current
}
