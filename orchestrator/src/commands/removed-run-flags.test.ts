import { expect, test } from 'bun:test'
import { refuseRemovedRunFlags } from './removed-run-flags.ts'

const refusedWith = (argv: string[], verb: 'run start' | 'run continue' | 'run retry') => {
  try {
    refuseRemovedRunFlags(argv, verb)
    return null
  } catch (error) {
    return (error as Error).message
  }
}

test.each([
  ['run start', ['do', 'implement', '--override-unbound', 'why', '--from-operator', 'go']],
  ['run start', ['do', 'implement', '--override-unbound=why', 'go']],
  ['run continue', ['5', '--from-operator', 'next']],
  ['run retry', ['5', '--override-unbound', 'why']],
] as const)('%s refuses a removed flag in %j with the entry form', (verb, argv) => {
  const refused = refusedWith([...argv], verb)
  expect(refused).toContain('refusal: run.override-unbound-removed')
  expect(refused).toContain(`on ${verb}`)
  expect(refused).toContain('--override dispatch.unbound-run --reason')
  expect(refused).toContain(`--ruling <question id> ${verb} ...`)
})

test('an argv without a removed flag, or with one after -- as prompt text, is left alone', () => {
  expect(refusedWith(['do', 'implement', '--follow', 'go'], 'run start')).toBeNull()
  expect(refusedWith(['do', 'implement', '--', '--from-operator'], 'run start')).toBeNull()
})
