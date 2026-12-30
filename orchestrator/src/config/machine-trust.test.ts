import { expect, test } from 'bun:test'
import { machineTrustLines } from './machine-trust.ts'

test('machine trust prints an idempotent result before the key id', () => {
  expect(machineTrustLines(0, 'machine-key')).toEqual(['already trusted', 'machine-key'])
  expect(machineTrustLines(1, 'machine-key')).toEqual(['machine-key'])
})
