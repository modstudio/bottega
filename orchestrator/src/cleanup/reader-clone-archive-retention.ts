// concern: archived reader clone retention
import { type Dirent, existsSync, lstatSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { refusal } from '../../../shared/refusal.ts'
import {
  parseReaderCloneArchiveStamp,
  type ReaderCloneArchive,
  readerCloneArchivePruneDecision,
} from '../close/reader-scratch-release.ts'
import { gitResult } from '../git/git-environment.ts'
import { RefusalError } from '../refusal-error.ts'
import { RUNS_DIR } from '../run/run-artifacts.ts'
import { removeWorktreeDirectory } from '../worktree/worktree-directory-removal.ts'
import type { CleanupPresentation } from './cleanup.ts'

export const READER_CLONE_ARCHIVE_RETENTION_DAYS = 14
const READER_CLONE_ARCHIVE_DELETIONS_PER_SWEEP = 20
export const STRAY_WORKTREE_ARCHIVE_PROJECT_MARKER = '.stray-worktree-archives'

export function readerCloneArchiveDirectory(runsDirectory = RUNS_DIR): string {
  return join(dirname(runsDirectory), 'archive', 'reader-clones')
}

type ArchivedDirectory = { path: string; archivedMs: number | null }

function archivedDirectories(
  root: string,
  onListFailure: (path: string, error: unknown) => void,
): ArchivedDirectory[] {
  let rootEntries: Dirent[]
  try {
    rootEntries = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    onListFailure(root, error)
    return []
  }
  return rootEntries.flatMap((entry) => {
    if (!entry.isDirectory()) return []
    const path = join(root, entry.name)
    // Stray directories sit one level below a marked project container. Every
    // unmarked directory retains the original whole-reader-clone layout.
    if (!existsSync(join(path, STRAY_WORKTREE_ARCHIVE_PROJECT_MARKER)))
      return [{ path, archivedMs: parseReaderCloneArchiveStamp(path) }]
    let projectEntries: Dirent[]
    try {
      projectEntries = readdirSync(path, { withFileTypes: true })
    } catch (error) {
      onListFailure(path, error)
      return []
    }
    return projectEntries
      .filter((child) => child.isDirectory())
      .map((child) => {
        const childPath = join(path, child.name)
        return { path: childPath, archivedMs: parseReaderCloneArchiveStamp(childPath) }
      })
  })
}

/** Name the repository that still registers this archive as a worktree, if one does. */
function registeringRepository(path: string): string | null {
  const pointer = lstatSync(join(path, '.git'), { throwIfNoEntry: false })
  if (!pointer?.isFile()) return null
  const common = gitResult(['rev-parse', '--path-format=absolute', '--git-common-dir'], path)
  return common.ok ? common.stdout.trim() : null
}

/** Git removes an archive it registers, so no stale record keeps the branch checked out. */
function deleteArchive(path: string): string | null {
  const repository = registeringRepository(path)
  if (!repository) {
    rmSync(path, { recursive: true })
    return null
  }
  const removed = removeWorktreeDirectory({
    repoRoot: repository,
    path,
    locked: 'refuse',
    requireClean: false,
  })
  if (!removed.ok)
    throw new RefusalError(
      refusal(
        'cleanup.archive-registered',
        `git worktree remove refused ${path}: ${removed.message}`,
        removed.locked
          ? { kind: 'command', argv: ['git', '-C', repository, 'worktree', 'unlock', path] }
          : { kind: 'edit', text: 'resolve the reported removal error, then retry the sweep' },
      ),
    )
  return removed.pending ? `pending deletion of ${removed.pending}: ${removed.reason}` : null
}

/** Remove expired whole-clone archives, or report exactly what a dry run would remove. */
export function pruneReaderCloneArchives(input: {
  dryRun: boolean
  presentation: Pick<CleanupPresentation, 'log' | 'error'>
  runsDirectory?: string
  nowMs?: number
}): { deleted: number; deferred: number; kept: number; failed: number } {
  const root = readerCloneArchiveDirectory(input.runsDirectory)
  const counts = { deleted: 0, deferred: 0, kept: 0, failed: 0 }
  if (!existsSync(root)) return counts
  const nowMs = input.nowMs ?? Date.now()
  const archives: ReaderCloneArchive[] = []
  const archivesToRead = archivedDirectories(root, (path, error) => {
    counts.failed++
    input.presentation.error(
      `could not list reader clone archives in ${path}: ${String((error as Error).message ?? error)}`,
    )
  })
  for (const archive of archivesToRead) {
    try {
      archives.push({
        path: archive.path,
        archivedMs: archive.archivedMs ?? statSync(archive.path).mtimeMs,
      })
    } catch (error) {
      counts.failed++
      input.presentation.error(
        `could not read the archived time of reader clone archive ${archive.path}: ${String((error as Error).message ?? error)}`,
      )
    }
  }
  const decision = readerCloneArchivePruneDecision({
    archives,
    nowMs,
    retentionDays: READER_CLONE_ARCHIVE_RETENTION_DAYS,
    deletionCap: READER_CLONE_ARCHIVE_DELETIONS_PER_SWEEP,
  })
  counts.deferred = decision.deferred
  counts.kept = archives.length - decision.delete.length - decision.deferred
  if (counts.deferred > 0)
    input.presentation.log(
      `deferred ${counts.deferred} expired reader clone archives because the per-sweep deletion limit is ${READER_CLONE_ARCHIVE_DELETIONS_PER_SWEEP}`,
    )
  for (const path of decision.delete) {
    try {
      if (input.dryRun) input.presentation.log(`would delete expired reader clone archive ${path}`)
      else {
        const pending = deleteArchive(path)
        input.presentation.log(
          `deleted expired reader clone archive ${path}${pending ? `; ${pending}` : ''}`,
        )
      }
      counts.deleted++
    } catch (error) {
      counts.failed++
      input.presentation.error(
        `could not delete reader clone archive ${path}: ${String((error as Error).message ?? error)}`,
      )
    }
  }
  return counts
}
