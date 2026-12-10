// concern: refusal-override vocabulary
/** The one declaration of who an override is attributed to; a user override is proven by a ruling, a bypass is an agent's own. */
const OVERRIDE_TYPES = ['user', 'bypass'] as const
export type OverrideType = (typeof OVERRIDE_TYPES)[number]
