// concern: worktree inventory
/** Parses Git's stable worktree inventory for change-tree ownership. */

import { realpathOrSpelled } from '../git/checkout-identity.ts'
import type { ObservedWorktree } from '../lifecycle/tree-identity.ts'

function observeWorktreeField(tree: ObservedWorktree, line: string): void {
  if (line.startsWith('HEAD ')) {
    tree.head = line.slice('HEAD '.length)
  } else if (line.startsWith('branch refs/heads/')) {
    tree.branch = line.slice('branch refs/heads/'.length)
  } else if (line === 'locked' || line.startsWith('locked ')) {
    tree.locked = true
    tree.lockReason = line === 'locked' ? null : line.slice('locked '.length)
  }
}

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
        head: null,
        locked: false,
        lockReason: null,
      }
    } else if (current) observeWorktreeField(current, line)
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
  return found
    ? { branch: found.branch, head: found.head, locked: found.locked, lockReason: found.lockReason }
    : null
}
