// concern: binary override flags
/** Splits the leading override flags off the binary's argv. Knows the three flag names and their two forms; must not know which refusal they pass or read any process state. */
import { PLATFORM_SLUG } from '../shared/brand.ts'
import { refusal, renderRefusal } from '../shared/refusal.ts'

export type LeadingOverrideFlags = { override?: string; reason?: string; ruling?: string }

const FLAG_NAMES = ['override', 'reason', 'ruling'] as const

/** Takes `--override`, `--reason` and `--ruling` off the front of `argv`, up to the first other token. */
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
            text: `${PLATFORM_SLUG} --override <code> --reason <why> [--ruling <question id>] <command>`,
          }),
        ),
      }
    if (flags[flag] !== undefined) return repeated(name, flags[flag], value)
    flags[flag] = value
    index += 2
  }
  const rest = argv.slice(index)
  if (index > 0 && rest.length === 0)
    return {
      refusal: renderRefusal(
        refusal('cli.override-flags-without-command', 'refusing override flags with no command', {
          kind: 'edit',
          text: `${PLATFORM_SLUG} --override <code> --reason <why> [--ruling <question id>] <command>`,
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
