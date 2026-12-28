import { expect, test } from 'bun:test'
import type { startBoundedSync } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readNetworkProviderAddress } from './network-provider-adapter.ts'

test('a failed provider command is distinct from an empty address and names both remedies', () => {
  const spawn = (() => ({
    exitCode: 127,
    stdout: '',
    stderr: 'command not found',
  })) as typeof startBoundedSync
  expect(() => readNetworkProviderAddress('tailscale', spawn)).toThrow(
    `machine.network.provider tailscale command failed with exit code 127; get tailscale running, or clear the provider with ${PLATFORM_SLUG} config set --machine machine.network.provider ''`,
  )
})

test('a provider command that is not installed names both remedies', () => {
  const spawn = (() => {
    throw new Error('Executable not found in $PATH: "tailscale"')
  }) as typeof startBoundedSync
  expect(() => readNetworkProviderAddress('tailscale', spawn)).toThrow(
    `machine.network.provider tailscale command could not start (Executable not found in $PATH: "tailscale"); get tailscale running, or clear the provider with ${PLATFORM_SLUG} config set --machine machine.network.provider ''`,
  )
})

test('a successful provider command returns an address or an explicit empty result', () => {
  const address = (() => ({
    exitCode: 0,
    stdout: '100.64.0.1\n',
    stderr: '',
  })) as typeof startBoundedSync
  const empty = (() => ({ exitCode: 0, stdout: '\n', stderr: '' })) as typeof startBoundedSync
  expect(readNetworkProviderAddress('tailscale', address)).toBe('100.64.0.1')
  expect(readNetworkProviderAddress('tailscale', empty)).toBeNull()
})
