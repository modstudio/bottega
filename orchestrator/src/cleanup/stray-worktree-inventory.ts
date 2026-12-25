// concern: stray worktree directory inventory and archival
/** Observes non-git worktree-root children and archives only established candidates. */

import type { Database } from 'bun:sqlite'
import type { Dirent, Stats } from 'node:fs'
import {
  accessSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { formatReaderCloneArchiveStamp } from '../close/reader-scratch-release.ts'
import { gitResult } from '../git/git-environment.ts'
import { inspectDirectoryTree } from '../worktree/directory-tree-inspection.ts'
import { unregisteredTreeFolderExpiry } from '../worktree/unregistered-tree-expiry.ts'
import { unregisteredWorktree } from '../worktree/unregistered-worktree.ts'
import { readerCloneCreator } from '../worktree/worktree-attribution.ts'
import {
  readerCloneArchiveDirectory,
  STRAY_WORKTREE_ARCHIVE_PROJECT_MARKER,
} from './reader-clone-archive-retention.ts'
import { type StrayWorktreeDecision, strayWorktreeDecision } from './stray-worktree-decision.ts'

export type StrayWorktreeProject = { name: string; path: string }

export type StrayWorktreeDirectory = {
  project: string
  projectPath: string
  root: string
  path: string
  name: string
  modifiedMs: number
  ageMs: number
  claimed: boolean
  established: boolean
  reason: string | null
  decision: StrayWorktreeDecision
}

export type StrayWorktreeInventory = {
  directories: StrayWorktreeDirectory[]
  errors: string[]
}

function isWithin(path: string, root: string): boolean {
  const fromRoot = relative(root, path)
  return (
    fromRoot !== '' && fromRoot !== '..' && !fromRoot.startsWith('../') && !isAbsolute(fromRoot)
  )
}

function recordedWorktreePointers(
  database: Database,
  root: string,
  resolvedRoot: string,
  canonicalize: (path: string) => string,
): Set<string> {
  const pointers = database
    .query(
      `SELECT worktree path FROM run WHERE worktree IS NOT NULL
       UNION SELECT allocation_key path FROM resource_claim WHERE kind='worktree'`,
    )
    .all() as { path: string }[]
  return new Set(
    pointers.flatMap(({ path }) => {
      const spelledPath = resolve(path)
      let resolvedPath = spelledPath
      try {
        resolvedPath = canonicalize(path)
      } catch {
        // A recorded pointer can disappear while inventory is running. Its
        // absolute spelling remains a claim if it was beneath this root.
      }
      if (!isWithin(spelledPath, resolve(root)) && !isWithin(resolvedPath, resolvedRoot)) return []
      return [spelledPath, resolvedPath]
    }),
  )
}

function listedGitWorktrees(projectPath: string): { paths: Set<string>; error: string | null } {
  const result = gitResult(['worktree', 'list', '--porcelain'], projectPath)
  if (!result.ok)
    return {
      paths: new Set(),
      error: `could not list git worktrees for ${projectPath}: ${result.stderr.trim() || 'git failed'}`,
    }
  const paths = result.stdout
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => resolve(line.slice('worktree '.length)))
  return { paths: new Set(paths), error: null }
}

function unestablishedDirectory(input: {
  project: StrayWorktreeProject
  root: string
  path: string
  name: string
  nowMs: number
  reason: string
}): StrayWorktreeDirectory {
  const modifiedMs = (() => {
    try {
      return lstatSync(input.path).mtimeMs
    } catch {
      return input.nowMs
    }
  })()
  return {
    project: input.project.name,
    projectPath: input.project.path,
    root: input.root,
    path: input.path,
    name: input.name,
    modifiedMs,
    ageMs: Math.max(0, input.nowMs - modifiedMs),
    claimed: false,
    established: false,
    reason: input.reason,
    decision: {
      action: 'report-only',
      owner: `failed observation: ${input.reason}`,
    },
  }
}

function observeEntry(input: {
  entry: Dirent
  project: StrayWorktreeProject
  root: string
  resolvedRoot: string
  listedPaths: Set<string>
  pointers: Set<string>
  nowMs: number
}): StrayWorktreeDirectory | null {
  const { entry, project, root, resolvedRoot, listedPaths, pointers, nowMs } = input
  const path = join(root, entry.name)
  if (!entry.isDirectory() && !entry.isSymbolicLink()) return null
  let metadata: Stats
  let resolvedPath: string
  try {
    metadata = lstatSync(path)
    resolvedPath = realpathSync(path)
    if (!statSync(path).isDirectory()) return null
  } catch (error) {
    return unestablishedDirectory({
      project,
      root,
      path,
      name: entry.name,
      nowMs,
      reason: `directory cannot be inspected: ${String((error as Error).message ?? error)}`,
    })
  }
  const registration = unregisteredWorktree({
    projectPath: project.path,
    treePath: path,
    listedPaths: [...listedPaths],
  })
  if (!registration.unregistered) return null
  const inspected = inspectDirectoryTree(path)
  const withinRoot = isWithin(resolvedPath, resolvedRoot)
  const established = !metadata.isSymbolicLink() && withinRoot && inspected.reason === null
  const claimed = pointers.has(resolve(path)) || pointers.has(resolvedPath)
  const modifiedMs = Math.max(metadata.mtimeMs, inspected.modifiedMs)
  const ageMs = Math.max(0, nowMs - modifiedMs)
  const reason = metadata.isSymbolicLink()
    ? 'directory is symlinked'
    : !withinRoot
      ? 'directory resolves outside the worktrees root'
      : inspected.reason
  const expiry = unregisteredTreeFolderExpiry({
    hasGit: existsSync(join(path, '.git')),
    hasMarker: existsSync(join(path, '.orch-run')),
    runLikeName: readerCloneCreator(entry.name) !== null,
    lastActivityMs: modifiedMs,
    nowMs,
  })
  return {
    project: project.name,
    projectPath: project.path,
    root,
    path,
    name: entry.name,
    modifiedMs,
    ageMs,
    claimed,
    established,
    reason,
    decision: strayWorktreeDecision({
      established,
      claimed,
      expired: expiry.expired,
      expiresAt: expiry.expiresAt,
      owner: reason ? `failed observation: ${reason}` : undefined,
    }),
  }
}

export function inventoryStrayWorktreeDirectories(input: {
  project: StrayWorktreeProject
  database: Database
  nowMs?: number
  canonicalizePointer?: (path: string) => string
}): StrayWorktreeInventory {
  const nowMs = input.nowMs ?? Date.now()
  const root = join(input.project.path, '.claude', 'worktrees')
  if (!existsSync(root)) return { directories: [], errors: [] }
  try {
    if (lstatSync(root).isSymbolicLink()) {
      return {
        directories: [
          unestablishedDirectory({
            project: input.project,
            root,
            path: root,
            name: basename(root),
            nowMs,
            reason: 'worktrees root is symlinked',
          }),
        ],
        errors: [],
      }
    }
    accessSync(root, constants.R_OK)
  } catch (error) {
    return {
      directories: [
        unestablishedDirectory({
          project: input.project,
          root,
          path: root,
          name: basename(root),
          nowMs,
          reason: `worktrees root is unreadable: ${String((error as Error).message ?? error)}`,
        }),
      ],
      errors: [],
    }
  }

  let resolvedRoot: string
  try {
    resolvedRoot = realpathSync(root)
  } catch (error) {
    return {
      directories: [],
      errors: [
        `could not resolve worktrees root ${root}: ${String((error as Error).message ?? error)}`,
      ],
    }
  }

  const listed = listedGitWorktrees(input.project.path)
  if (listed.error) return { directories: [], errors: [listed.error] }
  const pointers = recordedWorktreePointers(
    input.database,
    root,
    resolvedRoot,
    input.canonicalizePointer ?? realpathSync,
  )
  let entries: Dirent[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    return {
      directories: [],
      errors: [
        `could not read worktrees root ${root}: ${String((error as Error).message ?? error)}`,
      ],
    }
  }
  const directories = entries.flatMap((entry) => {
    const observed = observeEntry({
      entry,
      project: input.project,
      root,
      resolvedRoot,
      listedPaths: listed.paths,
      pointers,
      nowMs,
    })
    return observed ? [observed] : []
  })
  return { directories, errors: [] }
}

export function archiveStrayWorktreeDirectory(input: {
  directory: StrayWorktreeDirectory
  runsDirectory?: string
  now?: Date
}): { ok: true; destination: string } | { ok: false; error: string } {
  if (input.directory.decision.action !== 'archive')
    return { ok: false, error: `decision is ${input.directory.decision.action}, not archive` }
  return archiveDirectoryByPath({
    project: input.directory.project,
    projectPath: input.directory.projectPath,
    root: input.directory.root,
    path: input.directory.path,
    name: input.directory.name,
    runsDirectory: input.runsDirectory,
    now: input.now,
    expectedKind: 'unregistered',
  })
}

/**
 * Move one directory below a worktrees root into the archive, whatever decided it may go. A
 * failure names the archive directory and says whether the archive refused the directory or a
 * write failed.
 */
export function archiveDirectoryByPath(input: {
  project: string
  projectPath: string
  root: string
  path: string
  name: string
  runsDirectory?: string
  now?: Date
  expectedKind: 'unregistered' | 'registered' | 'live-pointer'
}):
  | { ok: true; destination: string }
  | { ok: false; error: string; archivePath: string; reason: 'refused' | 'write-failed' } {
  const archiveRoot = resolve(readerCloneArchiveDirectory(input.runsDirectory))
  const archivePath = join(archiveRoot, input.project)
  const failed = (error: string, reason: 'refused' | 'write-failed' = 'refused') => ({
    ok: false as const,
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
    if (lstatSync(input.path).isSymbolicLink() || registration.kind !== input.expectedKind)
      return failed(
        `${input.path} is no longer an expected ${input.expectedKind} directory (observed ${registration.kind})`,
      )
    mkdirSync(join(destination, '..'), { recursive: true })
    writeFileSync(join(destination, '..', STRAY_WORKTREE_ARCHIVE_PROJECT_MARKER), '')
    if (input.expectedKind === 'registered') {
      const moved = gitResult(['worktree', 'move', source, destination], input.projectPath)
      if (!moved.ok)
        return failed(
          `git worktree move refused ${input.path}: ${moved.stderr.trim() || 'git failed'}`,
          'write-failed',
        )
      const archivedAt = input.now ?? new Date()
      utimesSync(destination, archivedAt, archivedAt)
      return { ok: true, destination }
    }
    try {
      renameSync(source, destination)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      cpSync(source, destination, { recursive: true, errorOnExist: true, preserveTimestamps: true })
      rmSync(source, { recursive: true })
    }
    const archivedAt = input.now ?? new Date()
    utimesSync(destination, archivedAt, archivedAt)
    return { ok: true, destination }
  } catch (error) {
    return failed(String((error as Error).message ?? error), 'write-failed')
  }
}
