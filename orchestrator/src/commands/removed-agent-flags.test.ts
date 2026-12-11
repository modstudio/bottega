import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { RefusalError } from '../refusal-error.ts'
import { refuseRemovedAgentFlags } from './removed-agent-flags.ts'

test('--allow-capacity-loss refuses with the entry form as its remedy', () => {
  const thrown = (() => {
    try {
      refuseRemovedAgentFlags(['agent', 'set', 'codex', '--model', 'm', '--allow-capacity-loss'])
    } catch (error) {
      return error
    }
  })()
  expect(thrown).toBeInstanceOf(RefusalError)
  const refusal = (thrown as RefusalError).refusalDetail
  expect(refusal.code).toBe('agent.allow-capacity-loss-removed')
  expect(JSON.stringify(refusal.remedies)).toContain(
    `${PLATFORM_SLUG} --override agent.capacity-loss --reason`,
  )
})

test('an agent set without the removed flag passes untouched', () => {
  expect(() => refuseRemovedAgentFlags(['agent', 'set', 'codex', '--model', 'm'])).not.toThrow()
  expect(() =>
    refuseRemovedAgentFlags(['agent', 'set', 'codex', '--', '--allow-capacity-loss']),
  ).not.toThrow()
})
