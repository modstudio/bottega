import { describe, expect, test } from 'bun:test'
import {
  UNREGISTERED_TREE_EXPIRY_MS,
  unregisteredTreeExpiry,
} from './unregistered-tree-expiry.ts'

describe('unregistered tree expiry', () => {
  const lastActivityMs = Date.parse('2026-12-01T00:00:00.000Z')

  test.each([
    [UNREGISTERED_TREE_EXPIRY_MS - 1, false],
    [UNREGISTERED_TREE_EXPIRY_MS, true],
    [UNREGISTERED_TREE_EXPIRY_MS + 1, true],
  ])('expires at the seven day boundary', (elapsed, expired) => {
    expect(unregisteredTreeExpiry(lastActivityMs, lastActivityMs + elapsed)).toEqual({
      expired,
      expiresAt: '2026-12-08T00:00:00.000Z',
    })
  })
})
