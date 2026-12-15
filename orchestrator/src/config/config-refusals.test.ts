import { expect, test } from 'bun:test'
import { RefusalError } from '../refusal-error.ts'
import { validateHostedValue } from './config-entry-policy.ts'

function refused(run: () => unknown): RefusalError {
  try {
    run()
  } catch (error) {
    if (error instanceof RefusalError) return error
    throw error
  }
  throw new Error('expected a refusal')
}

test('a non-numeric subscription price carries its own code and one remedy', () => {
  const error = refused(() => validateHostedValue('subscription.codex.monthly_usd', '-1'))
  expect(error.refusalDetail.code).toBe('config.subscription-price-invalid')
  expect(error.refusalDetail.remedies).toHaveLength(1)
})
