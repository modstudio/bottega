// concern: terminal run change-tree release adapter

import { releaseChangeTreeByPath } from '../close/change-tree-release.ts'
import { reclaimTerminalTree } from '../close/close-out.ts'
import type { Worktree } from '../worktree/worktree-types.ts'

export const reclaimTerminalChangeTree = (
  runId: string,
  worktree: Worktree,
  extraPids: number[],
  pgid: number | null,
  closeOutLeaseHeld: boolean,
) =>
  reclaimTerminalTree(runId, worktree, extraPids, pgid, closeOutLeaseHeld, releaseChangeTreeByPath)
