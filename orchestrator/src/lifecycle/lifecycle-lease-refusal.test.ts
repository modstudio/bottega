import { expect, test } from 'bun:test'
import { LifecycleLeaseHeldError } from '../record/record-api-client-lifecycle.ts'
import { lifecycleLeaseHeldRefusal } from './lifecycle-lease-refusal.ts'

test('held lease refusal names its code, holder session, and expiry', () => {
  const refusal = lifecycleLeaseHeldRefusal(
    'DEV-3011',
    new LifecycleLeaseHeldError('holder-session', '2026-12-27T04:00:00.000Z'),
  )
  expect(refusal.refusalDetail).toMatchObject({
    code: 'change.lease-held',
    condition: 'change DEV-3011 is held by session holder-session until 2026-12-27T04:00:00.000Z',
  })
})
