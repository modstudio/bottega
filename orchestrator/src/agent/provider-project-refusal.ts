// concern: provider credential policy
/** Owns provider-backed agent refusals shared by routing and launch. */

import { refusal, renderRefusal } from '../../../shared/refusal.ts'

export function providerProjectRequiredRefusal(): string {
  return renderRefusal(
    refusal(
      'agent.provider-project-required',
      'provider-backed agent requires a registered project',
      {
        kind: 'edit',
        text: 'run the command from a registered project',
      },
    ),
  )
}
