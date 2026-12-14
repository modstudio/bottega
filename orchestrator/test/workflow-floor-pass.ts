// concern: workflow test infrastructure
/** Lets a test close a step whose floor it does not exercise, through the one override entry. Knows the ambient request; must not know any workflow or floor. */

import type { OverrideRequest } from '../src/refusal-override/refusal-override-request.ts'
import { installResolvedOverrideRequest } from './override-install.ts'

/**
 * Passes every floor refusal that follows, each as one user override with its own record, until a
 * test installs `null`. Pair it with `afterEach(() => installOverrideRequest(null))`.
 */
export function passEveryFloor(): void {
  const request: OverrideRequest = {
    get code() {
      // A pass is spent once; the read that asks for it installs the next one. The code is a getter, so the actors are stated rather than resolved from it.
      installResolvedOverrideRequest(request, { actors: 'allow' })
      return 'workflow.floor-unmet' as const
    },
    reason: 'the test closes a step whose floor it does not exercise',
    type: 'user',
    rulingId: null,
  }
  installResolvedOverrideRequest(request, { actors: 'allow' })
}
