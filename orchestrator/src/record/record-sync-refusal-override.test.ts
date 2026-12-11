import { expect, test } from 'bun:test'
import type { RecordPayload } from './record-sync-contract.ts'
import { refusalOverrideValues } from './record-sync-refusal-override.ts'

const ID = '01990000-0000-7000-8000-000000001885'
const payload = (spentAt: unknown): RecordPayload => ({
  id: ID,
  spaceId: ID,
  machineId: ID,
  code: 'hook.main-checkout-guard',
  type: 'bypass',
  subjectKind: 'checkout',
  subjectId: '/repo',
  reason: 'why',
  disposition: 'accepted',
  at: '2026-12-01T00:00:00.000Z',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
  spentAt,
})

test('the hosted values carry the spent time and null when the row is unspent', () => {
  expect(refusalOverrideValues(payload('2026-12-02T00:00:00.000Z'), null).spentAt).toEqual(
    new Date('2026-12-02T00:00:00.000Z'),
  )
  expect(refusalOverrideValues(payload(null), null).spentAt).toBeNull()
})
