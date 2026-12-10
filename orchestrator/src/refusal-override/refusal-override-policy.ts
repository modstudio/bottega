// concern: refusal-override policy
/** Decides whether an override may pass a coded refusal. Knows the passable codes and the bypass policy; must not know the database, the command line or the clock. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type Refusal, refusal } from '../../../shared/refusal.ts'

/** Every refusal an override can pass. A site adopts the pass by adding its code here. */
export const PASSABLE_REFUSAL_CODES = [
  'pull-request.override-without-operator',
  'pull-request.triage-incomplete',
  'dispatch.unbound-run',
] as const

export type PassableRefusalCode = (typeof PASSABLE_REFUSAL_CODES)[number]

export const BYPASS_POLICIES = ['user-only', 'bypassable'] as const
export type BypassPolicy = (typeof BYPASS_POLICIES)[number]

const OVERRIDE_TYPES = ['user', 'bypass'] as const
export type OverrideType = (typeof OVERRIDE_TYPES)[number]

/** The one table of declared policy; a passable code left out follows `refusal.bypass-default`. */
export const DECLARED_BYPASS_POLICY: Readonly<Partial<Record<PassableRefusalCode, BypassPolicy>>> =
  {
    'pull-request.override-without-operator': 'user-only',
    'pull-request.triage-incomplete': 'bypassable',
  }

export function isPassableRefusalCode(code: string): code is PassableRefusalCode {
  return (PASSABLE_REFUSAL_CODES as readonly string[]).includes(code)
}

/** The refusal an unknown code earns, listing every valid code. */
export function unknownCodeRefusal(code: string): Refusal {
  return refusal(
    'refusal-override.unknown-code',
    `refusing --override ${code}: it is not a refusal code an override can pass; valid codes: ${PASSABLE_REFUSAL_CODES.join(', ')}`,
    { kind: 'edit', text: `rerun with --override <code> set to one of the valid codes` },
  )
}

/**
 * The remedy a passable refusal adds so an agent never has to discover the override form.
 * @public Each refusal site adopts it as it adopts `passRefusal`: DEV-2799, DEV-2804, DEV-2805, DEV-2806.
 */
export function overrideRemedy(code: PassableRefusalCode): { kind: 'edit'; text: string } {
  return {
    kind: 'edit',
    text: `rerun with ${PLATFORM_SLUG} --override ${code} --reason <why the refusal does not apply> before the command; add --ruling <question id> when the user confirmed it`,
  }
}

export type PassDecision = { pass: true } | { pass: false; refusal: Refusal }

/** Applies the bypass policy to one requested pass. */
export function decideRefusalPass(input: {
  code: PassableRefusalCode
  type: OverrideType
  declared: BypassPolicy | undefined
  bypassDefault: BypassPolicy
}): PassDecision {
  if (input.type === 'user') return { pass: true }
  const policy = input.declared ?? input.bypassDefault
  if (policy === 'bypassable') return { pass: true }
  return {
    pass: false,
    refusal: refusal(
      'refusal-override.user-only',
      `refusing an agent bypass of ${input.code}: only a user override passes it`,
      {
        kind: 'edit',
        text: `ask the user, wait for the recorded answer, then rerun with --ruling <question id> naming that question`,
      },
    ),
  }
}
