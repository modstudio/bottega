import { expect, test } from 'bun:test'
import { isRevisionlessLeftover } from './outbox-leftover.ts'

test('only revisioned tables on a hosted-configured install are leftovers', () => {
  expect(isRevisionlessLeftover('hub_task', 'hosted-configured')).toBe(true)
  expect(isRevisionlessLeftover('hub_note', 'hosted-configured')).toBe(true)
  expect(isRevisionlessLeftover('hub_interval', 'hosted-configured')).toBe(false)
  expect(isRevisionlessLeftover('hub_task', 'local-authoritative')).toBe(false)
})
