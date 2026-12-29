import { expect, test } from 'bun:test'
import {
  olderDataKeyIds,
  rowsBehind,
  shouldRotateAfterRevocation,
} from './config-service-rotation-policy.ts'

const key = (id: string, version: number, retiredAt: string | null = null) => ({
  id,
  version,
  retiredAt,
  createdAt: '2026-09-18T12:00:00.000Z',
  wraps: [],
})

test('rotation asks about all older keys, including keys already marked retired', () => {
  const current = key('current', 3)
  expect(
    olderDataKeyIds(current, [
      key('old-b', 2, current.createdAt),
      current,
      key('old-a', 1),
      key('newer', 4),
    ]),
  ).toEqual(['old-a', 'old-b'])
})

test('rows behind share the same filter for both kinds of secret', () => {
  const older = { dekId: 'old' }
  expect(rowsBehind([older, { dekId: 'current' }, { dekId: null }], 'current')).toEqual([older])
})

test('revocation rotation policy compares only revocation and data-key timestamps', () => {
  const current = key('dek', 1)
  current.createdAt = '2026-06-01T00:00:00.000Z'
  expect(shouldRotateAfterRevocation(current, [])).toBe(false)
  expect(shouldRotateAfterRevocation(current, [{ revokedAt: null }])).toBe(false)
  expect(shouldRotateAfterRevocation(current, [{ revokedAt: current.createdAt }])).toBe(false)
  expect(shouldRotateAfterRevocation(current, [{ revokedAt: '2026-05-31T23:59:59.999Z' }])).toBe(
    false,
  )
  expect(shouldRotateAfterRevocation(current, [{ revokedAt: '2026-06-01T00:00:00.001Z' }])).toBe(
    true,
  )
})
