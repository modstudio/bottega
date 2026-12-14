import { expect, test } from 'bun:test'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { REMOVED_OVERRIDE_FLAGS } from '../../../shared/override-vocabulary.ts'
import { RefusalError } from '../refusal-error.ts'
import { isPassableRefusalCode } from '../refusal-override/refusal-override-policy.ts'
import { addRemovedFlags, refuseRemovedFlags } from './removed-flags.ts'

const rows = REMOVED_OVERRIDE_FLAGS.flatMap((row) => row.verbs.map((verb) => ({ row, verb })))

/** The command a verb's hidden flags are declared on, with the flag typed the way a caller would. */
function parsed(verb: string, typed: readonly string[]): Command {
  const command = addRemovedFlags(new Command('verb'), verb).exitOverride()
  command.allowUnknownOption(false).allowExcessArguments(true)
  command.parse([...typed], { from: 'user' })
  return command
}

function refusalOf(options: Record<string, unknown>, verb: string): RefusalError {
  try {
    refuseRemovedFlags(options, verb)
  } catch (error) {
    if (error instanceof RefusalError) return error
    throw error
  }
  throw new Error('expected a refusal')
}

test.each(rows.map(({ row, verb }) => [verb, row.flag, row] as const))(
  '%s hides %s from --help and still refuses it with the entry form',
  (verb, flag, row) => {
    const typed = flag.includes('<') ? [flag.split(' ')[0]!, 'why'] : [flag]
    expect(isPassableRefusalCode(row.passes)).toBe(true)
    const command = parsed(verb, typed)
    expect(command.helpInformation()).not.toContain(typed[0]!)
    const refusal = refusalOf(command.opts(), verb)
    expect(refusal.refusalDetail.code).toBe(row.refusalCode)
    expect(refusal.refusalDetail.condition).toContain(`${typed[0]} on ${verb}`)
    expect(refusal.message).toContain(`${PLATFORM_SLUG} --override ${row.passes} --reason`)
    expect(refusal.message.includes('for example')).toBe(row.example === true)
  },
)

test('a run turn refusal shows a worked example naming the verb', () => {
  const refusal = refusalOf({ fromOperator: true }, 'run continue')
  expect(refusal.message).toContain(
    `for example ${PLATFORM_SLUG} --override dispatch.unbound-run --reason <why> --ruling <question id> run continue ...`,
  )
})

test('--force-in-flight and its --from-operator pairing refuse together on machine migrate', () => {
  const refusal = refusalOf({ forceInFlight: 'why', fromOperator: true }, 'machine migrate')
  expect(refusal.refusalDetail.condition).toBe(
    'refusing --force-in-flight and --from-operator on machine migrate: they were removed and pass nothing',
  )
  expect(refusal.refusalDetail.code).toBe('database.force-in-flight-removed')
})

test('a flag refuses only on its own verb, and an unused flag passes', () => {
  expect(() => refuseRemovedFlags({ forceInject: 'x' }, 'doc list')).not.toThrow()
  expect(() => refuseRemovedFlags({ forceInject: 'x' }, undefined)).not.toThrow()
  expect(() => refuseRemovedFlags({}, 'doc set')).not.toThrow()
})
