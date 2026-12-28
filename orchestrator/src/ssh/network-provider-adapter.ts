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
  const refuse = (reason: string): never => {
    throw new Error(
      `machine.network.provider tailscale command ${reason}; get tailscale running, or clear the provider with ${clearProviderCommand}`,
    )
  }
  let result: ReturnType<typeof startBoundedSync>
  try {
    result = spawn(['tailscale', 'ip', '-4'], { budget: 'setup-command' })
  } catch (error) {
    return refuse(`could not start (${error instanceof Error ? error.message : String(error)})`)
  }
  if (result.exitCode !== 0) return refuse(`failed with exit code ${result.exitCode}`)
  return result.stdout.trim().split(/\s+/)[0] || null
}
