// concern: binary override flags
/** Splits the leading override flags off the binary's argv. Knows the four flag names and their two forms; must not know which refusal they pass or read any process state. */
import {
  isRefusalOverrideDisposition,
  REFUSAL_OVERRIDE_DISPOSITIONS,
} from '../orchestrator/src/refusal-override/refusal-override-vocabulary.ts'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import { refusal, renderRefusal } from '../shared/refusal.ts'

export type LeadingOverrideFlags = {
  override?: string
  reason?: string
  ruling?: string
  disposition?: string
}

const FLAG_NAMES = ['override', 'reason', 'ruling', 'disposition'] as const

const WORKING_FORM = `${PLATFORM_SLUG} --override <code> --reason <why> [--ruling <question id>] [--disposition <false-positive|disproportionate>] <command>`

/** Takes `--override`, `--reason`, `--ruling` and `--disposition` off the front of `argv`, up to the first other token. */
export function splitLeadingOverrideFlags(
  argv: readonly string[],
): { flags: LeadingOverrideFlags; rest: string[] } | { refusal: string } {
  const flags: LeadingOverrideFlags = {}
  let index = 0
  while (index < argv.length) {
    const token = argv[index]!
    const equals = token.indexOf('=')
    const name = equals === -1 ? token : token.slice(0, equals)
    const flag = FLAG_NAMES.find((candidate) => name === `--${candidate}`)
    if (!flag) break
    if (equals !== -1) {
      const given = token.slice(equals + 1)
      if (flags[flag] !== undefined) return repeated(name, flags[flag], given)
      if (flag === 'disposition' && !isRefusalOverrideDisposition(given))
        return unknownDisposition(given)
      flags[flag] = given
      index += 1
      continue
    }
    const value = argv[index + 1]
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
    index += 2
  }
  const rest = argv.slice(index)
  if (index > 0 && rest.length === 0)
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
    refusal: renderRefusal(
      refusal(
        'cli.override-disposition-unknown',
        `refusing --disposition ${value}: it is not a disposition; valid values: ${REFUSAL_OVERRIDE_DISPOSITIONS.join(', ')}`,
        {
          kind: 'edit',
          text: 'rerun with --disposition set to one of the valid values, before the command',
        },
      ),
    ),
  }
}
