// concern: refusal-override vocabulary
/** The one declaration of who an override is attributed to; a user override is proven by a ruling, a bypass is an agent's own. */
const OVERRIDE_TYPES = ['user', 'bypass'] as const
export type OverrideType = (typeof OVERRIDE_TYPES)[number]

/** The one declaration of how a recorded pass was judged; the flag, the request and the record read it. */
export const REFUSAL_OVERRIDE_DISPOSITIONS = [
  'false-positive',
  'disproportionate',
  'accepted',
] as const
export type RefusalOverrideDisposition = (typeof REFUSAL_OVERRIDE_DISPOSITIONS)[number]

/** Whether a flag value names one of the three dispositions. */
export function isRefusalOverrideDisposition(value: string): value is RefusalOverrideDisposition {
  return (REFUSAL_OVERRIDE_DISPOSITIONS as readonly string[]).includes(value)
}
