import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { assertConfigWriteAllowed, configSpaceSelection } from '../commands/config.ts'
import { RefusalError } from '../refusal-error.ts'
import { configHome, validateHostedValue } from './config-entry-policy.ts'

function refused(run: () => unknown): RefusalError {
  try {
    run()
  } catch (error) {
    if (error instanceof RefusalError) return error
    throw error
  }
  throw new Error('expected a refusal')
}

test('every config command and entry refusal carries its own code and one remedy', () => {
  const codes = [
    refused(() => configSpaceSelection('set', '', false, () => 'retry here')),
    refused(() => configHome('no.such.key')),
    refused(() => configHome('display.timezone', 'machine')),
    refused(() => validateHostedValue('display.timezone', 'Mars/Olympus')),
    refused(() => validateHostedValue('subscription.codex.monthly_usd', '-1')),
    refused(() => assertConfigWriteAllowed('autonomy.release', 'promote', { BOTTEGA_RUN_ID: '1' })),
  ].map((error) => {
    expect(error.refusalDetail.remedies).toHaveLength(1)
    return error.refusalDetail.code
  })
  expect(codes).toEqual([
    'config.space-slug-required',
    'config.key-family-unknown',
    'config.key-wrong-home',
    'config.timezone-invalid',
    'config.subscription-price-invalid',
    'config.worker-run-user-only',
  ])
})

test('the worker-run refusal names the user as the one who runs the command', () => {
  const error = refused(() =>
    assertConfigWriteAllowed('autonomy.release', 'promote', { BOTTEGA_RUN_ID: '1' }),
  )
  expect(error.refusalDetail.condition).toContain('user-only')
  expect(error.message).toContain(`cleared by: ask the user to run ${PLATFORM_SLUG} machine config`)
})
