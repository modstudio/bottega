import { expect, test } from 'bun:test'
import { scriptsMissingRuntimeRegistration } from './script-runtime-registration.ts'

test('scripts that open the default store register the runtime or use a read-only opener', () => {
  const offenders = scriptsMissingRuntimeRegistration()

  expect(
    offenders,
    `scripts missing standard runtime registration:\n${offenders.join('\n')}`,
  ).toEqual([])
})
