// concern: refusal-override vocabulary
import { type Refusal, refusal } from '../../../shared/refusal.ts'

/** The one declaration of who an override is attributed to; a user override is proven by a ruling, a bypass is an agent's own. */
const OVERRIDE_TYPES = ['user', 'bypass'] as const
export type OverrideType = (typeof OVERRIDE_TYPES)[number]

/** The one declaration of how a recorded pass was judged; the flag, the request and the record read it. */
const REFUSAL_OVERRIDE_DISPOSITIONS = ['false-positive', 'disproportionate', 'accepted'] as const
export type RefusalOverrideDisposition = (typeof REFUSAL_OVERRIDE_DISPOSITIONS)[number]

/** The one declaration of which dispositions judge a refusal wrong; the report filter and the feedback note both read it. */
export const WRONG_REFUSAL_OVERRIDE_DISPOSITIONS = [
  'false-positive',
  'disproportionate',
] as const satisfies readonly RefusalOverrideDisposition[]

/** Whether a flag value names one of the three dispositions. */
export function isRefusalOverrideDisposition(value: string): value is RefusalOverrideDisposition {
  return (REFUSAL_OVERRIDE_DISPOSITIONS as readonly string[]).includes(value)
}

/** The one refusal for a --disposition value outside the three; the flag splitter and the request builder both raise it. */
export function unknownDispositionRefusal(value: string): Refusal {
  return refusal(
    'cli.override-disposition-unknown',
    `refusing --disposition ${value}: it is not a disposition; valid values: ${REFUSAL_OVERRIDE_DISPOSITIONS.join(', ')}`,
    { kind: 'edit', text: 'rerun with --disposition set to one of the valid values' },
  )
}
