import { expect, mock, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { ConfigValueMissingError } from '../../../shared/config-store-read.ts'
import { FLY_METRICS_OPERATOR_CREDENTIAL } from '../../../shared/operator-credentials.ts'
import { operatorCredentialPresent, resolveOperatorCredential } from './operator-credential.ts'

const identity = { provider: 'fly', name: 'metrics', type: 'token' } as const

test('a non-empty override wins without resolving the typed credential', async () => {
  let called = false
  const value = await resolveOperatorCredential(identity, 'TOKEN_OVERRIDE', undefined, {
    env: { TOKEN_OVERRIDE: 'override-value' },
    resolve: async () => {
      called = true
      return 'stored-value'
    },
  })

  expect(value).toBe('override-value')
  expect(called).toBeFalse()
})

test('a missing typed credential returns undefined', async () => {
  expect(
    await resolveOperatorCredential(identity, 'TOKEN_OVERRIDE', undefined, {
      env: {},
      resolve: async () => undefined,
    }),
  ).toBeUndefined()
})

test('an unconfigured record session returns undefined', async () => {
  expect(
    await resolveOperatorCredential(identity, 'TOKEN_OVERRIDE', undefined, {
      env: {},
      resolve: async () => {
        throw new ConfigClientError('not-configured', '/v1/config')
      },
    }),
  ).toBeUndefined()
})

test('any other resolution failure is thrown', async () => {
  const failure = new Error('credential service unavailable')
  await expect(
    resolveOperatorCredential(identity, 'TOKEN_OVERRIDE', undefined, {
      env: {},
      resolve: async () => {
        throw failure
      },
    }),
  ).rejects.toBe(failure)
})

test('the caller abort signal reaches stored credential resolution', async () => {
  const controller = new AbortController()
  let observedSignal: AbortSignal | undefined
  await resolveOperatorCredential(identity, 'TOKEN_OVERRIDE', controller.signal, {
    env: {},
    resolve: async (_identity, signal) => {
      observedSignal = signal
      return 'stored-value'
    },
  })
  expect(observedSignal).toBe(controller.signal)
})

test('credential presence uses metadata without opening the stored value', async () => {
  const metadata = mock(async () => ({ path: 'credential/fly/metrics/token' }) as never)

  await expect(
    operatorCredentialPresent(FLY_METRICS_OPERATOR_CREDENTIAL, {
      metadata,
      project: PLATFORM_SLUG,
    }),
  ).resolves.toBeTrue()
  expect(metadata).toHaveBeenCalledTimes(1)
})

test('credential presence reports false for a missing value and rethrows a failed read', async () => {
  await expect(
    operatorCredentialPresent(FLY_METRICS_OPERATOR_CREDENTIAL, {
      metadata: async (path) => {
        throw new ConfigValueMissingError(path)
      },
      project: PLATFORM_SLUG,
    }),
  ).resolves.toBeFalse()
  const unreachable = new ConfigClientError('unreachable', 'hosted record unreachable')
  await expect(
    operatorCredentialPresent(FLY_METRICS_OPERATOR_CREDENTIAL, {
      metadata: async () => {
        throw unreachable
      },
      project: PLATFORM_SLUG,
    }),
  ).rejects.toBe(unreachable)
})
