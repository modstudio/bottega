import { expect, spyOn, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import * as configClientModule from '../../../shared/config-client.ts'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { ConfigValueMissingError } from '../../../shared/config-store-read.ts'
import {
  projectRecordIdentityRefusal,
  runtimeConfigValueText,
  runtimeOptionalConfigValue,
} from './runtime.ts'

test('missing project record identity names the project push remedy', () => {
  expect(projectRecordIdentityRefusal('example')).toContain(`${PLATFORM_SLUG} project push`)
})

test('optional config treats a missing value as absent', async () => {
  await expect(
    runtimeOptionalConfigValue('fixture/path', {}, async () => {
      throw new ConfigValueMissingError('fixture/path')
    }),
  ).resolves.toEqual({ state: 'absent' })
})

test('optional config treats a not-configured client as absent', async () => {
  await expect(
    runtimeOptionalConfigValue('fixture/path', {}, async () => {
      throw new ConfigClientError('not-configured', '/v1/config')
    }),
  ).resolves.toEqual({ state: 'absent' })
})

test('optional config rethrows every other client failure', async () => {
  const failure = new ConfigClientError('unreachable', '/v1/config/values')
  await expect(
    runtimeOptionalConfigValue('fixture/path', {}, async () => {
      throw failure
    }),
  ).rejects.toBe(failure)
})

test('runtime reads pass the caller abort signal into the config client', async () => {
  const controller = new AbortController()
  const failure = new Error('stop before reading the store')
  let observedSignal: AbortSignal | undefined
  const client = spyOn(configClientModule, 'configClient').mockImplementation(
    (_env, _transport, _token, signal) => {
      observedSignal = signal
      throw failure
    },
  )
  try {
    await expect(
      runtimeConfigValueText('fixture/path', { signal: controller.signal }),
    ).rejects.toBe(failure)
    expect(observedSignal).toBe(controller.signal)
  } finally {
    client.mockRestore()
  }
})
