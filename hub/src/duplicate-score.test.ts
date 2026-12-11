import { expect, test } from 'bun:test'
import { duplicateScore, duplicateTokenSet } from './duplicate-score.ts'

test('version-shaped tokens are removed and bare integers stay', () => {
  expect([...duplicateTokenSet('Release 0.5.42 and v1.2 of 2.0')]).toEqual(['release'])
  expect([...duplicateTokenSet('Fix task 2838')]).toEqual(['fix', 'task', '2838'])
})

test('titles differing only by a version score as identical', () => {
  expect(duplicateScore('Release 0.5.43', 'Release 0.5.42')).toBe(1)
})

test('titles without versions score as before', () => {
  expect(duplicateScore('alpha beta gamma', 'alpha beta delta')).toBeCloseTo(0.5)
})
