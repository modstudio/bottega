// concern: SSH network provider adapter
/** Runs only the configured provider's own address command. */

import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { NetworkProvider } from '../../../shared/machine-config.ts'

const clearProviderCommand = `${PLATFORM_SLUG} config set --machine machine.network.provider ''`

export function readNetworkProviderAddress(
  provider: NetworkProvider,
  spawn: typeof startBoundedSync = startBoundedSync,
): string | null {
  if (!provider) return null
  const result = spawn(['tailscale', 'ip', '-4'], { budget: 'setup-command' })
  if (result.exitCode !== 0) {
    throw new Error(
      `machine.network.provider tailscale command failed with exit code ${result.exitCode}; get tailscale running, or clear the provider with ${clearProviderCommand}`,
    )
  }
  return result.stdout.trim().split(/\s+/)[0] || null
}
