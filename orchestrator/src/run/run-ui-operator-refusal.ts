// concern: run operator authority refusal

import { refusal } from '../../../shared/refusal.ts'

/** Build the shared refusal for UI-channel actions without operator attribution. */
export const runUiOperatorRefusal = () =>
  refusal('run.ui-requires-operator', '--channel ui requires --from-operator')
