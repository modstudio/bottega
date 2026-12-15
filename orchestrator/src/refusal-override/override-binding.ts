// concern: refusal-override binding
/** Decides which override code a stored user ruling was given for. Knows the passable codes and the `--for-override` form; must not know the database or the answer paths. */
import { z } from 'zod'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type Refusal, refusal, renderRefusal } from '../../../shared/refusal.ts'
import { isPassableRefusalCode, type PassableRefusalCode } from './refusal-override-policy.ts'

export const FOR_OVERRIDE_FLAG = '--for-override'

/** The one shape of a `for_override` value on every surface: a refusal code an override can pass. */
export const forOverrideCodeSchema = z
  .string()
  .refine(isPassableRefusalCode, 'for_override must be a refusal code an override can pass')

function unknownForOverrideRefusal(value: string): Refusal {
  return refusal(
    'refusal-override.for-override-unknown',
    `refusing ${FOR_OVERRIDE_FLAG} ${value}: it is not a refusal code an override can pass`,
    {
      kind: 'edit',
      text: `rerun with ${FOR_OVERRIDE_FLAG} set to a code printed by '${PLATFORM_SLUG} override report', or drop ${FOR_OVERRIDE_FLAG}`,
    },
  )
}

/** Validates one `--for-override` value against the passable codes; the error is the coded refusal. */
export function requireForOverrideCode(value: string): PassableRefusalCode {
  if (isPassableRefusalCode(value)) return value
  throw new Error(renderRefusal(unknownForOverrideRefusal(value)))
}

/** A binding records which code a user ruling was given for, so it needs a ruling the user gave. */
export function bindingNeedsUserRefusal(
  code: string | null | undefined,
  userRuled: boolean,
): Refusal | null {
  if (code === null || code === undefined || userRuled) return null
  return refusal(
    'refusal-override.binding-needs-user',
    `refusing ${FOR_OVERRIDE_FLAG}: it binds a ruling the user gave, and this answer is not attributed to the user; nothing was stored`,
    {
      kind: 'edit',
      text: `add --from-operator to the answer, or drop ${FOR_OVERRIDE_FLAG}`,
    },
  )
}

/** Throws the coded refusal when a binding is offered without a user-attributed ruling. */
export function requireUserForBinding(code: string | null | undefined, userRuled: boolean): void {
  const refused = bindingNeedsUserRefusal(code, userRuled)
  if (refused) throw new Error(renderRefusal(refused))
}

/** Takes `--for-override <code>` out of an argument list, validating the code once at the edge. */
export function parseForOverrideArgs(args: readonly string[]): {
  argv: string[]
  code: PassableRefusalCode | null
} {
  const argv: string[] = []
  let code: PassableRefusalCode | null = null
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg !== FOR_OVERRIDE_FLAG && !arg.startsWith(`${FOR_OVERRIDE_FLAG}=`)) {
      argv.push(arg)
      continue
    }
    if (code !== null) throw new Error(`${FOR_OVERRIDE_FLAG} may be supplied only once`)
    const value =
      arg === FOR_OVERRIDE_FLAG ? (args[++index] ?? '') : arg.slice(FOR_OVERRIDE_FLAG.length + 1)
    code = requireForOverrideCode(value)
  }
  return { argv, code }
}

/** The refusal a ruling given for one override code earns when it is offered for another; unbound rulings pass. */
export function rulingBindingRefusal(
  ruling: string,
  bound: string | null,
  requested: string,
): Refusal | null {
  if (bound === null || bound === requested) return null
  return refusal(
    'refusal-override.ruling-bound-elsewhere',
    `refusing --ruling ${ruling}: the user gave it for ${bound}, and it does not pass ${requested}`,
    {
      kind: 'edit',
      text: `ask the user, record the answer with '${PLATFORM_SLUG} question answer <id> --from-operator ${FOR_OVERRIDE_FLAG} ${requested}', then rerun with --ruling naming that question`,
    },
  )
}
