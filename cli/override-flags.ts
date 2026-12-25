// concern: binary override flags
/** Splits the leading override flags off the binary's argv. Knows the four flag names and their two forms; must not know which refusal they pass or read any process state. */
import {
  isRefusalOverrideDisposition,
  unknownDispositionRefusal,
} from '../orchestrator/src/refusal-override/refusal-override-vocabulary.ts'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import {
  type OverrideFlagName,
  readLeadingOverrideFlags,
  renderOverrideEntry,
} from '../shared/override-vocabulary.ts'
import { refusal, renderRefusal } from '../shared/refusal.ts'

export type LeadingOverrideFlags = Partial<Record<OverrideFlagName, string>>

const WORKING_FORM = renderOverrideEntry({
  bin: PLATFORM_SLUG,
  code: '<code>',
  ruling: 'optional',
  disposition: 'optional',
  followedBy: '<command>',
})

/** Takes `--override`, `--reason`, `--ruling` and `--disposition` off the front of `argv`, up to the first other token. */
export function splitLeadingOverrideFlags(
  argv: readonly string[],
): { flags: LeadingOverrideFlags; rest: string[] } | { refusal: string } {
  const flags: LeadingOverrideFlags = {}
  const { given, length } = readLeadingOverrideFlags(argv)
  for (const { flag, name, value } of given) {
    if (value === undefined)
      return {
        refusal: renderRefusal(
          refusal('cli.override-flag-value-missing', `refusing ${name}: it needs a value`, {
            kind: 'edit',
            text: WORKING_FORM,
          }),
        ),
      }
    if (flags[flag] !== undefined) return repeated(name, flags[flag], value)
    if (flag === 'disposition' && !isRefusalOverrideDisposition(value))
      return unknownDisposition(value)
    flags[flag] = value
  }
  const rest = argv.slice(length)
  if (length > 0 && rest.length === 0)
    return {
      refusal: renderRefusal(
        refusal('cli.override-flags-without-command', 'refusing override flags with no command', {
          kind: 'edit',
          text: WORKING_FORM,
        }),
      ),
    }
  return { flags, rest }
}

function repeated(name: string, first: string, second: string): { refusal: string } {
  return {
    refusal: renderRefusal(
      refusal(
        'cli.override-flag-repeated',
        `${name} may be supplied only once; received ${first} and ${second}`,
        { kind: 'edit', text: `give ${name} once, before the command` },
      ),
    ),
  }
}

function unknownDisposition(value: string): { refusal: string } {
  return {
    refusal: renderRefusal(unknownDispositionRefusal(value)),
  }
}
