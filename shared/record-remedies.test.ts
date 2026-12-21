import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from './brand.ts'
import {
  pinnedSpaceMismatchRemedy,
  pinnedUserMismatchRemedy,
  recordUnreachableRefusal,
} from './record-remedies.ts'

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

test('the pinned-space refusal names the file that pins the home space and the init command', () => {
  const text = pinnedSpaceMismatchRemedy('space-1', '/cfg/hosted-config-space')
  expect(text).toContain('/cfg/hosted-config-space')
  expect(text).toContain('space-1')
  expect(text).toContain(`${PLATFORM_SLUG} machine config machine init --space <slug>`)
})

test('the pinned-user refusal names the same file and the init command', () => {
  const text = pinnedUserMismatchRemedy('user-1', '/cfg/hosted-config-space')
  expect(text).toContain('/cfg/hosted-config-space')
  expect(text).toContain(`${PLATFORM_SLUG} machine config machine init --space <slug>`)
})
