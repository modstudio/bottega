// concern: operator SSH path protection
/** Covers the managed files and follows existing links when a sandbox launches. */

import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { machineSshKey, managedSshFiles } from '../ssh/ssh-file-layout.ts'
import { carveBackOutsideProtected, isAtOrBelow } from './area-read-policy.ts'

export function sshDenyWritePaths(home: string): string[] {
  const directory = join(home, '.ssh')
  return [directory, ...Object.values(managedSshFiles).map((name) => join(directory, name))]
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

/** Link targets outside ~/.ssh, which a denial of that directory does not reach. */
export function sshLinkTargets(home: string): string[] {
  const directory = join(home, '.ssh')
  const covered = [directory, ...resolvedSshPaths([directory])]
  const files = [...sshDenyWritePaths(home), join(directory, machineSshKey)]
  return [...new Set(resolvedSshPaths(files))].filter(
    (target) => !covered.some((parent) => isAtOrBelow(target, parent)),
  )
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
  const keyPath = join(home, '.ssh', machineSshKey)
  const privateKey = [keyPath, ...resolvedSshPaths([keyPath])]
  const managedPaths = sshDenyWritePaths(home)
  return {
    ...filesystem,
    denyRead: [...new Set([...filesystem.denyRead, ...privateKey])],
    denyWrite: [
      ...new Set([
        ...filesystem.denyWrite,
        ...managedPaths,
        ...resolvedSshPaths(managedPaths),
        ...privateKey,
      ]),
    ],
    allowWithinDeny: filesystem.allowWithinDeny.filter((path) =>
      carveBackOutsideProtected(path, privateKey),
    ),
  }
}
