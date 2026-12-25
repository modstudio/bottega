// concern: cleanup sweep filesystem orphan archival
/** Rechecks every tree user under the cleanup lock before moving an expiring orphan. */

import type { Database } from 'bun:sqlite'
import { realpathSync } from 'node:fs'
import { namedProjectTreePaths } from '../close/tree-keep.ts'
import { treeProcessCwdHold } from '../close/tree-process-cwd-hold.ts'
import type { Project } from '../project/projects.ts'
import { liveWorktreeSharers } from '../resources/resource-ownership.ts'
import type { OpenCursorWorktree } from '../workflow/workflow-cursor-worktrees.ts'
import { withCleanupLock } from './cleanup.ts'
import { orphanClaimRuling } from './cleanup-sweep-orphan-claims.ts'
import { archiveDirectoryByPath } from './stray-worktree-inventory.ts'

export function archiveExpiringFilesystemOrphan(input: {
  database: Database
  project: Project
  root: string
  path: string
  name: string
  label: string
  kind: 'registered' | 'live-pointer'
  cursorWorktrees: OpenCursorWorktree[]
  keep: (line: string, reason: string) => void
  log: (line: string) => void
  error: (line: string) => void
}): { archived: boolean; failed: boolean } {
  let archived = false
  let failed = false
  try {
    withCleanupLock(input.project.path, `archive ${input.label}`, input.path, () => {
      const sharers = liveWorktreeSharers(input.database, {
        record_id: '',
        worktree: input.path,
      })
      const claim = orphanClaimRuling(input.path, sharers.length, false)
      if (claim.action === 'claimed') {
        input.keep(`${input.label}  ${claim.keepLine}`, claim.keepReason)
        return
      }
      if (claim.action === 'shared-before') {
        const owners = sharers.map(({ record_id, status }) => `${record_id} (${status})`).join(', ')
        input.keep(`${input.label}  ${claim.keepLine}: ${owners}`, claim.keepReason)
        return
      }
      const named = namedProjectTreePaths(input.project.name, input.cursorWorktrees, input.database)
      if (named.has(realpathSync(input.path))) {
        input.keep(
          `${input.label}  named by an open cursor or live run`,
          'tree held because an open cursor or live run names it',
        )
        return
      }
      const processHold = treeProcessCwdHold({
        runId: input.name,
        worktree: input.path,
        treeAbsent: false,
      })
      if (processHold) {
        input.keep(`${input.label}  ${processHold.detail}`, processHold.detail)
        return
      }
      const result = archiveDirectoryByPath({
        project: input.project.name,
        projectPath: input.project.path,
        root: input.root,
        path: input.path,
        name: input.name,
        expectedKind: input.kind,
      })
      if (!result.ok) {
        failed = true
        input.keep(`${input.label}  archive refused: ${result.error}`, result.error)
        input.error(`could not archive ${input.label}: ${result.error}`)
        return
      }
      archived = true
      input.log(`archived ${input.label} at ${result.destination}`)
    })
  } catch (error) {
    failed = true
    const detail = error instanceof Error ? error.message : String(error)
    input.keep(`${input.label}  archive refused: ${detail}`, detail)
    input.error(`could not archive ${input.label}: ${detail}`)
  }
  return { archived, failed }
}
