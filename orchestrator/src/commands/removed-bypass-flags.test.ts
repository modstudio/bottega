import { expect, test } from 'bun:test'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  addRemovedBypassFlags,
  type RemovedVerb,
  refuseRemovedBypassFlags,
  removedVerbOf,
} from './removed-bypass-flags.ts'

function refusalOf(options: Record<string, unknown>, verb: RemovedVerb): RefusalError {
  try {
    refuseRemovedBypassFlags(options, verb)
  } catch (error) {
    if (error instanceof RefusalError) return error
    throw error
  }
  throw new Error('expected a refusal')
}

test('--force-inject on doc set refuses and names the entry form', () => {
  const refusal = refusalOf({ forceInject: 'because' }, 'doc set')
  expect(refusal.refusalDetail.code).toBe('doc.force-inject-removed')
  expect(refusal.message).toContain(`${PLATFORM_SLUG} --override doc.oversized-inject`)
})

test('--force-in-flight and its --from-operator pairing refuse together on machine migrate', () => {
  const refusal = refusalOf({ forceInFlight: 'why', fromOperator: true }, 'machine migrate')
  expect(refusal.refusalDetail.condition).toContain('--force-in-flight and --from-operator')
  expect(refusal.message).toContain('--override database.runs-in-flight')
})

test('a bare --from-operator on machine migrate refuses with the in-flight removed code', () => {
  expect(refusalOf({ fromOperator: true }, 'machine migrate').refusalDetail.code).toBe(
    'database.force-in-flight-removed',
  )
})

test('--allow-incomplete refuses on project add and project set', () => {
  for (const verb of ['project add', 'project set'] as const)
    expect(refusalOf({ allowIncomplete: true }, verb).message).toContain(
      '--override project.incomplete-declaration',
    )
})

test('a flag refuses only on its own verb, and no flag passes', () => {
  expect(() =>
    refuseRemovedBypassFlags({ forceInject: 'x' }, removedVerbOf('doc list')),
  ).not.toThrow()
  expect(() => refuseRemovedBypassFlags({}, 'doc set')).not.toThrow()
})

test('the removed flags are declared hidden so Commander hands them to the refusal', () => {
  const command = addRemovedBypassFlags(new Command('set'), 'doc set').exitOverride()
  expect(command.helpInformation()).not.toContain('force-inject')
  command.parse(['--force-inject', 'because'], { from: 'user' })
  expect(command.opts().forceInject).toBe('because')
})
