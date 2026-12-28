// concern: operator SSH path protection
/** Covers the managed files and follows existing links when a sandbox launches. */

import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { carveBackOutsideProtected } from './area-read-policy.ts'

export function sshDenyWritePaths(home: string): string[] {
  const directory = join(home, '.ssh')
  return [
    directory,
    ...['config', 'authorized_keys', `${PLATFORM_SLUG}_hosts`, `known_hosts_${PLATFORM_SLUG}`].map(
      (name) => join(directory, name),
    ),
  ]
}

function resolvedSshPaths(paths: readonly string[]): string[] {
  return paths.flatMap((path) => {
    try {
      return [realpathSync(path)]
    } catch {
      return []
    }
  })
}

export function protectSshTargets(
  home: string,
  filesystem: {
    denyRead: string[]
    denyWrite: string[]
    allowWithinDeny: string[]
    allowWrite: string[]
  },
) {
  const keyPath = join(home, '.ssh', 'machines_ed25519')
  const privateKey = [keyPath, ...resolvedSshPaths([keyPath])]
  const managedPaths = sshDenyWritePaths(home)
  return {
    ...filesystem,
    denyRead: [...new Set([...filesystem.denyRead, ...privateKey])],
    denyWrite: [
      ...new Set([...filesystem.denyWrite, ...managedPaths, ...resolvedSshPaths(managedPaths)]),
    ],
    allowWithinDeny: filesystem.allowWithinDeny.filter((path) =>
      carveBackOutsideProtected(path, privateKey),
    ),
  }
}
