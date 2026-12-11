/** The two bypass policies a refusal override can follow; machine config and the override policy both read this tuple. */
export const BYPASS_POLICIES = ['bypassable', 'user-only'] as const
export type BypassPolicy = (typeof BYPASS_POLICIES)[number]
