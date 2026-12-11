import { expect, test } from 'bun:test'
import { duplicateTokenSet } from './duplicate-score.ts'

test('version-shaped tokens are removed and bare integers stay', () => {
  expect([...duplicateTokenSet('Release 0.5.42 and v1.2 of 2.0')]).toEqual(['release'])
  expect([...duplicateTokenSet('Fix task 2838')]).toEqual(['fix', 'task', '2838'])
})
