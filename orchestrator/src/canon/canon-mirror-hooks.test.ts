import { expect, test } from 'bun:test'
import { assertNoAttributionInMirrorMessage } from './canon-mirror-hooks.ts'

test('a revision reason that credits an AI is refused with its remedy', () => {
  const marker = ['Co-Authored-By:', 'Claude <noreply@anthropic.com>'].join(' ')
  expect(() =>
    assertNoAttributionInMirrorMessage('DEV-1 Mirror canon', `Reason: ${marker}`),
  ).toThrow('doc set --scope canon --reason')
})

test('ordinary discussion of an agent is allowed', () => {
  expect(() =>
    assertNoAttributionInMirrorMessage('DEV-1 Mirror canon', 'Reason: Claude reads this guide'),
  ).not.toThrow()
})
