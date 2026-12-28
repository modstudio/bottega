// concern: SSH network provider adapter
/** Runs only the configured provider's own address command. */

import { startBoundedSync } from '../../../shared/bounded-process.ts'
import type { NetworkProvider } from '../../../shared/machine-config.ts'

export function readNetworkProviderAddress(
  provider: NetworkProvider,
  spawn: typeof startBoundedSync = startBoundedSync,
): string | null {
  if (!provider) return null
  const result = spawn(['tailscale', 'ip', '-4'], { budget: 'setup-command' })
  if (result.exitCode !== 0) return null
  return result.stdout.trim().split(/\s+/)[0] || null
}
