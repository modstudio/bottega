// concern: refusal-override binding
/** Decides which override code a stored user ruling was given for. Knows the passable codes and the `--for-override` form; must not know the database or the answer paths. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type Refusal, refusal } from '../../../shared/refusal.ts'
import {
  isPassableRefusalCode,
  type PassableRefusalCode,
  unknownCodeRefusal,
} from './refusal-override-policy.ts'

export const FOR_OVERRIDE_FLAG = '--for-override'

/** Validates one `--for-override` value against the passable codes; the error is the coded refusal. */
export function requireForOverrideCode(value: string): PassableRefusalCode {
  if (isPassableRefusalCode(value)) return value
  throw new Error(
    `${FOR_OVERRIDE_FLAG} ${value}: ${unknownCodeRefusal(value).condition}\nrefusal: ${unknownCodeRefusal(value).code}`,
  )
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
