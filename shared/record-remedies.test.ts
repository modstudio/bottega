import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from './brand.ts'
import { RECORD_API_REACHABILITY_REMEDY, recordUnreachableRefusal } from './record-remedies.ts'

test('record API reachability remedy names the machine config key', () => {
  expect(RECORD_API_REACHABILITY_REMEDY).toBe(
    'check machine config record.api_url and make the hosted record API reachable, then retry',
  )
})

test('hosted-record unreachable refusal names the origin, outcome, and doctor remedy', () => {
  for (const [outcome, statement] of [
    ['probe', 'nothing was written'],
    ['idempotent', 'safe to retry'],
    ['non-idempotent', 'the write may have been applied; check before retrying'],
  ] as const) {
    const refusal = recordUnreachableRefusal(
      'https://record.example.test',
      'connection refused',
      outcome,
    )

    expect(refusal).toContain(
      'the hosted record at https://record.example.test could not be reached',
    )
    expect(refusal).toContain('connection refused')
    expect(refusal).toContain(statement)
    expect(refusal).toContain(`cleared by: ${PLATFORM_SLUG} record doctor`)
  }
})
