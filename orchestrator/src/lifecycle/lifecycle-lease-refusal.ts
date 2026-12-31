// concern: lifecycle lease refusal
/** Presents one stable refusal for a foreign live lifecycle lease. */

import { refusal } from '../../../shared/refusal.ts'
import type { LifecycleLeaseHeldError } from '../record/record-api-client-lifecycle.ts'
import { RefusalError } from '../refusal-error.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import { changeLabel } from './change-label.ts'

export function lifecycleLeaseHeldRefusal(
  taskKey: string | null,
  error: LifecycleLeaseHeldError,
  flowNumber?: number | null,
): RefusalError {
  const label = changeLabel({ taskKey, number: flowNumber ?? null })
  return new RefusalError(
    refusal(
      'change.lease-held',
      `${label} is held by session ${error.ownerSession} until ${error.leaseUntil}`,
      [
        {
          kind: 'edit',
          text: `wait until ${error.leaseUntil}, or message session ${error.ownerSession} through the board`,
        },
        ...(taskKey === null
          ? []
          : [overrideRemedy('change.lease-held', { kind: 'task', id: taskKey })]),
      ],
    ),
  )
}
