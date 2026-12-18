// concern: worktree inventory
/** Parses Git's stable worktree inventory for change-tree ownership. */

import { realpathOrSpelled } from '../git/checkout-identity.ts'
import type { ObservedWorktree } from '../lifecycle/tree-identity.ts'

/** Parse every path from Git's stable worktree inventory, including its lock reason. */
export function observedChangeWorktrees(
  porcelain: string,
): (ObservedWorktree & { path: string })[] {
  const observed: (ObservedWorktree & { path: string })[] = []
  let current: (ObservedWorktree & { path: string }) | null = null
  for (const line of porcelain.replaceAll('\0', '\n').split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current) observed.push(current)
      current = {
        path: line.slice('worktree '.length),
        branch: null,
        locked: false,
        lockReason: null,
      }
    } else if (current && line.startsWith('branch refs/heads/')) {
      current.branch = line.slice('branch refs/heads/'.length)
    } else if (current && (line === 'locked' || line.startsWith('locked '))) {
      current.locked = true
      current.lockReason = line === 'locked' ? null : line.slice('locked '.length)
    }
  }
  if (current) observed.push(current)
  return observed
}

export function observedChangeWorktree(
  porcelain: string,
  expectedPath: string,
): ObservedWorktree | null {
  const resolvedPath = realpathOrSpelled(expectedPath)
  const found = observedChangeWorktrees(porcelain).find(
    (item) => item.path === expectedPath || item.path === resolvedPath,
  )
  return found ? { branch: found.branch, locked: found.locked, lockReason: found.lockReason } : null
}
