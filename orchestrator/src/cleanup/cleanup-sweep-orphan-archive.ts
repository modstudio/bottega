// concern: cleanup sweep filesystem orphan archival
/** Rechecks every tree user under the cleanup lock before moving an expiring orphan. */

import type { Database } from 'bun:sqlite'
import type { Project } from '../project/projects.ts'
import type { OpenCursorWorktree } from '../workflow/workflow-cursor-worktrees.ts'
import { withCleanupLock } from './cleanup.ts'
import { archiveDirectoryByPath } from './stray-worktree-inventory.ts'
import { treeArchiveHold } from './tree-archive-hold.ts'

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
      const hold = treeArchiveHold({
        database: input.database,
        projectName: input.project.name,
        path: input.path,
        runId: '',
        label: input.label,
        cursorWorktrees: input.cursorWorktrees,
      })
      if (hold) {
        failed ||= hold.failed
        input.keep(hold.line, hold.reason)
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
