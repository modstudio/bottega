// concern: one recheck for anything that still holds a worktree path

import type { Database } from 'bun:sqlite'
import { realpathSync } from 'node:fs'
import { namedProjectTreePaths } from '../close/tree-keep.ts'
import { treeProcessCwdHold } from '../close/tree-process-cwd-hold.ts'
import { liveWorktreeSharers } from '../resources/resource-ownership.ts'
import type { OpenCursorWorktree } from '../workflow/workflow-cursor-worktrees.ts'
import { orphanClaimRuling } from './cleanup-sweep-orphan-claims.ts'

export type TreeArchiveHold = {
  kind: 'claimed' | 'shared' | 'live' | 'named' | 'process'
  line: string
  reason: string
  failed: boolean
}

function worktreeSharerList(rows: { record_id: string; status: string }[]): string {
  return rows.map((owner) => `${owner.record_id} (${owner.status})`).join(', ')
}

export function treeArchiveHold(input: {
  database: Database
  projectName: string
  path: string
  runId: string
  label: string
  cursorWorktrees: OpenCursorWorktree[]
  lockedAlive?: boolean
  knownRunReclaim?: boolean
}): TreeArchiveHold | null {
  const sharers = liveWorktreeSharers(input.database, {
    record_id: input.runId,
    worktree: input.path,
  })
  const claim = orphanClaimRuling(input.path, sharers.length, Boolean(input.lockedAlive))
  if (claim.action === 'claimed')
    return {
      kind: 'claimed',
      line: `${input.label}  ${claim.keepLine}`,
      reason: claim.keepReason,
      failed: false,
    }
  if (claim.action === 'shared-before') {
    const owners = worktreeSharerList(sharers)
    return {
      kind: 'shared',
      line: `${input.label}  ${claim.keepLine}: ${owners}`,
      reason: claim.keepReason,
      failed: true,
    }
  }
  if (claim.action === 'live')
    return {
      kind: 'live',
      line: `${input.label}  ${claim.keepLine}`,
      reason: claim.keepReason,
      failed: false,
    }

  // A known run is itself expected to name and claim its reclaim candidate. Its existing
  // reclaim policy above is authoritative; archive candidates have no such self-owner.
  if (!input.knownRunReclaim) {
    const named = namedProjectTreePaths(input.projectName, input.cursorWorktrees, input.database)
    if (named.has(realpathSync(input.path)))
      return {
        kind: 'named',
        line: `${input.label}  named by an open cursor or live run`,
        reason: 'tree held because an open cursor or live run names it',
        failed: false,
      }
  }
  const process = treeProcessCwdHold({
    runId: input.runId,
    worktree: input.path,
    treeAbsent: false,
  })
  return process
    ? {
        kind: 'process',
        line: `${input.label}  ${process.detail}`,
        reason: process.detail,
        failed: false,
      }
    : null
}
