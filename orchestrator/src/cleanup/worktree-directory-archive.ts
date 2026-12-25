// concern: moving an approved worktree directory into the cleanup archive
/** Revalidates registration and lock ownership immediately before moving a directory. */

import {
  cpSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { formatReaderCloneArchiveStamp } from '../close/reader-scratch-release.ts'
import { gitResult, worktreeListPorcelainZ } from '../git/git-environment.ts'
import { unregisteredWorktree } from '../worktree/unregistered-worktree.ts'
import { observedChangeWorktree } from '../worktree/worktree-inventory.ts'
import {
  readerCloneArchiveDirectory,
  STRAY_WORKTREE_ARCHIVE_PROJECT_MARKER,
} from './reader-clone-archive-retention.ts'

type ArchiveFailureReason = 'refused' | 'write-failed'
type ArchiveResult =
  | { ok: true; destination: string }
  | { ok: false; error: string; archivePath: string; reason: ArchiveFailureReason }

export function isWithin(path: string, root: string): boolean {
  const fromRoot = relative(root, path)
  return (
    fromRoot !== '' && fromRoot !== '..' && !fromRoot.startsWith('../') && !isAbsolute(fromRoot)
  )
}

export function worktreeUnlockCommand(projectPath: string, path: string): string {
  return `git -C ${projectPath} worktree unlock ${path}`
}

function gitOperationError(args: string[], projectPath: string): string | null {
  try {
    const result = gitResult(args, projectPath)
    return result.ok ? null : result.stderr.trim() || 'git failed'
  } catch (error) {
    return String((error as Error).message ?? error)
  }
}

function restoreWorktreeLock(input: {
  projectPath: string
  source: string
  permittedLockReason?: string
}): string | null {
  return gitOperationError(
    ['worktree', 'lock', '--reason', input.permittedLockReason!, input.source],
    input.projectPath,
  )
}

function registeredMove(input: {
  projectPath: string
  path: string
  source: string
  destination: string
  permittedLockReason?: string
}): { ok: true } | { ok: false; error: string; reason: ArchiveFailureReason } {
  const observed = observedChangeWorktree(worktreeListPorcelainZ(input.projectPath), input.source)
  if (!observed)
    return {
      ok: false,
      error: `registered worktree ${input.path} disappeared from Git inventory`,
      reason: 'write-failed',
    }
  if (observed.locked && observed.lockReason !== input.permittedLockReason) {
    const lock = observed.lockReason === null ? 'none' : JSON.stringify(observed.lockReason)
    return {
      ok: false,
      error: `${input.path} is locked with reason ${lock}; run ${worktreeUnlockCommand(input.projectPath, input.path)} to clear it`,
      reason: 'refused',
    }
  }
  let unlocked = false
  if (observed.locked) {
    const release = gitResult(['worktree', 'unlock', input.source], input.projectPath)
    if (!release.ok)
      return {
        ok: false,
        error: `git worktree unlock refused ${input.path}: ${release.stderr.trim() || 'git failed'}`,
        reason: 'write-failed',
      }
    unlocked = true
  }
  const moveError = gitOperationError(
    ['worktree', 'move', input.source, input.destination],
    input.projectPath,
  )
  if (moveError === null) return { ok: true }
  const relockError = unlocked ? restoreWorktreeLock(input) : null
  return {
    ok: false,
    error: `git worktree move refused ${input.path}: ${moveError}${relockError === null ? '' : `; restoring lock ${JSON.stringify(input.permittedLockReason)} failed: ${relockError}`}`,
    reason: 'write-failed',
  }
}

/** Move one approved directory below a worktrees root into the archive. */
export function archiveDirectoryByPath(input: {
  project: string
  projectPath: string
  root: string
  path: string
  name: string
  runsDirectory?: string
  now?: Date
  expectedKind: 'unregistered' | 'registered' | 'live-pointer'
  permittedLockReason?: string
}): ArchiveResult {
  const archiveRoot = resolve(readerCloneArchiveDirectory(input.runsDirectory))
  const archivePath = join(archiveRoot, input.project)
  const failed = (error: string, reason: ArchiveFailureReason = 'refused'): ArchiveResult => ({
    ok: false,
    error,
    archivePath,
    reason,
  })
  try {
    const root = realpathSync(input.root)
    const source = realpathSync(input.path)
    if (!isWithin(source, root) || lstatSync(input.root).isSymbolicLink())
      return failed(`${input.path} is not below a non-symlinked worktrees root`)
    const destination = resolve(
      archiveRoot,
      input.project,
      `${input.name}-${formatReaderCloneArchiveStamp(input.now ?? new Date())}`,
    )
    if (!isWithin(destination, archiveRoot))
      return failed(`archive destination ${destination} is not strictly inside ${archiveRoot}`)
    const registration = unregisteredWorktree({ projectPath: input.projectPath, treePath: source })
    if (registration.kind === 'foreign')
      return failed(`${input.path} belongs to repository ${registration.repositoryPath}`)
    if (lstatSync(input.path).isSymbolicLink() || registration.kind !== input.expectedKind)
      return failed(
        `${input.path} is no longer an expected ${input.expectedKind} directory (observed ${registration.kind})`,
      )
    mkdirSync(join(destination, '..'), { recursive: true })
    writeFileSync(join(destination, '..', STRAY_WORKTREE_ARCHIVE_PROJECT_MARKER), '')
    if (input.expectedKind === 'registered') {
      const moved = registeredMove({ ...input, source, destination })
      if (!moved.ok) return failed(moved.error, moved.reason)
    } else {
      try {
        renameSync(source, destination)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
        cpSync(source, destination, {
          recursive: true,
          errorOnExist: true,
          preserveTimestamps: true,
        })
        rmSync(source, { recursive: true })
      }
    }
    const archivedAt = input.now ?? new Date()
    utimesSync(destination, archivedAt, archivedAt)
    return { ok: true, destination }
  } catch (error) {
    return failed(String((error as Error).message ?? error), 'write-failed')
  }
}
