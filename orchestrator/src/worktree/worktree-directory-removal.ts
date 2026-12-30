// concern: removal of a linked worktree and retry of its displaced directory
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { nulPathListArgs, splitNulPaths } from '../../../shared/git-path-list.ts'
import { git, gitResult, worktreeListPorcelainZ } from '../git/git-environment.ts'
import { parseChangeTreeLockReason } from '../lifecycle/tree-identity.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import { DOCKER_BUDGET, DOCKER_EXECUTABLE } from '../resources/docker-executable.ts'
import { observedChangeWorktree } from './worktree-inventory.ts'

const REMOVAL_IMAGE = 'alpine:3.22'
const PENDING_MINIMUM_AGE_MS = 10 * 60_000
const KEPT_PREFIX = 'kept-'
const KEPT_REASON = 'removal was refused and the folder needs a decision'
const SUBMODULE_REFUSAL = 'fatal: working trees containing submodules cannot be moved or removed'

type RemovalResult =
  | { ok: true; pending: null; reason: null }
  | { ok: true; pending: string; reason: string }
  | { ok: false; message: string; locked?: true }

const removed = { ok: true, pending: null, reason: null } as const
const refused = (message: string): RemovalResult => ({ ok: false, message })
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

type StayedRemoval = { path: string; reason: string }

function markKept(path: string, reason: string): StayedRemoval {
  const kept = join(dirname(path), `${KEPT_PREFIX}${basename(path)}`)
  try {
    renameSync(path, kept)
    return { path: kept, reason: `${KEPT_REASON}: ${reason}` }
  } catch (error) {
    return { path, reason: `${reason}; could not mark ${path} as kept: ${errorText(error)}` }
  }
}

function gitCommonDirectory(repoRoot: string): string {
  return git(['rev-parse', '--path-format=absolute', '--git-common-dir'], repoRoot)
}

function removalArea(commonDirectory: string): string {
  return join(commonDirectory, `${PLATFORM_SLUG}-removing`)
}

function areaExists(area: string): boolean {
  const info = lstatSync(area, { throwIfNoEntry: false })
  if (!info) return false
  if (!info.isDirectory()) throw new Error(`removal area ${area} is not a directory`)
  return true
}

export function removalContainerArgs(area: string, entry: string): string[] {
  if (!entry || entry === '.' || entry === '..' || entry.includes('/') || entry.includes('\\'))
    throw new Error(`invalid removal entry ${JSON.stringify(entry)}`)
  const source = `source=${area}`
  const mountSource = /[",\r\n]/.test(source) ? `"${source.replaceAll('"', '""')}"` : source
  return [
    DOCKER_EXECUTABLE,
    'run',
    '--rm',
    '--pull',
    'missing',
    '--network',
    'none',
    '--user',
    '0:0',
    '--entrypoint',
    'rm',
    '--mount',
    `type=bind,${mountSource},target=/removing`,
    REMOVAL_IMAGE,
    '-rf',
    '--',
    `/removing/${entry}`,
  ]
}

function deleteDirectoryContents(path: string): void {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isDirectory()) {
    rmSync(path, { force: true })
    return
  }
  for (const entry of readdirSync(path)) deleteDirectoryContents(join(path, entry))
  rmdirSync(path)
}

function deleteOrdinary(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true })
  } catch (error) {
    // Bun can report ENOTEMPTY when an inner unlink failed. Read the original
    // permission error by removing the remaining entries individually.
    if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error
    deleteDirectoryContents(path)
  }
}

function deleteEntry(area: string, entry: string): string | null {
  try {
    deleteOrdinary(join(area, entry))
    return null
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EACCES' && code !== 'EPERM') return errorText(error)
    try {
      const result = startBoundedSync(removalContainerArgs(area, entry), { budget: DOCKER_BUDGET })
      return result.exitCode === 0
        ? null
        : result.stderr.trim() || `Docker exited ${result.exitCode}`
    } catch (dockerError) {
      return `${errorText(error)}; ${errorText(dockerError)}`
    }
  }
}

function clearRegistration(
  repoRoot: string,
  path: string,
  locked: 'refuse' | 'override',
  requireClean = false,
): string | null {
  try {
    const force = requireClean ? [] : locked === 'override' ? ['--force', '--force'] : ['--force']
    const result = gitResult(['worktree', 'remove', ...force, '--', path], repoRoot)
    return result.ok ? null : result.stderr
  } catch (error) {
    return errorText(error)
  }
}

/** Strict clearing for recovery. Call under the project's worktree create lock. */
export function clearMissingWorktreeRegistration(
  repoRoot: string,
  path: string,
  permits?: (record: { locked: boolean; lockReason: string | null }) => boolean,
): string | null {
  try {
    const record = observedChangeWorktree(worktreeListPorcelainZ(repoRoot), path)
    if (!record) return null
    if (lstatSync(path, { throwIfNoEntry: false })) return `worktree ${path} exists again`
    if (permits && !permits(record))
      return `worktree ${path} has lock reason ${record.lockReason ?? 'none'}`
    return clearRegistration(repoRoot, path, 'override')
  } catch (error) {
    return errorText(error)
  }
}

function checkClean(path: string): string | null {
  const status = gitResult(['status', '--porcelain', '--untracked-files=normal'], path)
  if (!status.ok) return status.stderr
  if (status.stdout)
    return `fatal: '${path}' contains modified or untracked files, use --force to delete it`
  const modules = git(['rev-parse', '--path-format=absolute', '--git-path', 'modules'], path)
  if (existsSync(modules)) return SUBMODULE_REFUSAL
  const index = git(nulPathListArgs(['ls-files', '--stage']), path)
  return splitNulPaths(index).some((record) => {
    const link = /^160000 [^\t]+\t([\s\S]+)$/.exec(record)
    return link && existsSync(join(path, link[1]!, '.git'))
  })
    ? SUBMODULE_REFUSAL
    : null
}

function displaceAndRemove(input: {
  repoRoot: string
  path: string
  locked: 'refuse' | 'override'
  requireClean: boolean
}): RemovalResult {
  const { repoRoot, path, locked, requireClean } = input
  const area = removalArea(gitCommonDirectory(repoRoot))
  if (!areaExists(area)) mkdirSync(area, { recursive: true })
  const entry = `${basename(path)}-${randomUUID()}`
  const pending = join(area, entry)
  try {
    renameSync(path, pending)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    const failure = clearRegistration(repoRoot, path, locked, requireClean)
    return failure ? refused(failure) : removed
  }
  const failure = clearRegistration(repoRoot, path, locked)
  if (failure) {
    try {
      renameSync(pending, path)
    } catch (error) {
      const kept = markKept(
        pending,
        `${failure}; could not restore to ${path}: ${errorText(error)}`,
      )
      return refused(`${kept.path}: ${kept.reason}`)
    }
    return refused(failure)
  }
  const reason = deleteEntry(area, entry)
  return reason ? { ok: true, pending, reason } : removed
}

export function removeWorktreeDirectory(input: {
  repoRoot: string
  path: string
  locked: 'refuse' | 'override'
  requireClean: boolean
}): RemovalResult {
  const { repoRoot, path, locked, requireClean } = input
  try {
    const present = lstatSync(path, { throwIfNoEntry: false })
    if (!present && !existsSync(repoRoot)) return removed
    const recorded = observedChangeWorktree(worktreeListPorcelainZ(repoRoot), path)
    if (!present) {
      if (recorded) clearRegistration(repoRoot, path, locked)
      return removed
    }
    if (recorded?.locked && locked === 'refuse') {
      const reason = recorded.lockReason
      return {
        ok: false,
        locked: true,
        message: `fatal: cannot remove a locked working tree${reason ? `, lock reason: ${reason}` : ''}\nuse 'remove -f -f' to override or unlock first`,
      }
    }
    if (requireClean) {
      const failure = checkClean(path)
      if (failure) return refused(failure)
    }
    return displaceAndRemove(input)
  } catch (error) {
    return refused(`could not remove ${path}: ${errorText(error)}`)
  }
}

function readPointer(path: string): string | null {
  const info = lstatSync(path, { throwIfNoEntry: false })
  return info?.isFile() ? readFileSync(path, 'utf8').replace(/\r?\n$/, '') : null
}

function originalWorktreePath(commonDirectory: string, path: string): string | null {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return null
  const pointer = readPointer(join(path, '.git'))
  if (!pointer?.startsWith('gitdir: ')) return null
  // The checkout moved, so its relative pointer can only identify the admin folder by name.
  const name = basename(pointer.slice('gitdir: '.length))
  if (!name || name === '.' || name === '..') return null
  const admin = join(commonDirectory, 'worktrees', name)
  if (!lstatSync(admin, { throwIfNoEntry: false })?.isDirectory()) return null
  const gitdir = readPointer(join(admin, 'gitdir'))
  return gitdir && basename(gitdir) === '.git' ? dirname(resolve(admin, gitdir)) : null
}

function recoverInterruptedRemoval(
  repoRoot: string,
  original: string,
  displaced: string,
  dryRun: boolean,
): StayedRemoval | null {
  if (
    !lstatSync(displaced, { throwIfNoEntry: false }) ||
    lstatSync(original, { throwIfNoEntry: false })
  )
    return null
  const record = observedChangeWorktree(worktreeListPorcelainZ(repoRoot), original)
  if (!record) return null
  const owner = parseChangeTreeLockReason(record.lockReason)
  const override = record.locked && owner && basename(original) === `orch-${owner.changeId}`
  if (dryRun) {
    return record.locked && !override
      ? {
          path: displaced,
          reason: `worktree ${original} is locked${record.lockReason ? `: ${record.lockReason}` : ''}`,
        }
      : null
  }
  const failure = clearRegistration(repoRoot, original, override ? 'override' : 'refuse')
  return failure ? markKept(displaced, failure) : null
}

function retryPendingEntry(
  repoRoot: string,
  commonDirectory: string,
  area: string,
  entry: string,
  dryRun: boolean,
): StayedRemoval | null {
  const path = join(area, entry)
  if (entry.startsWith(KEPT_PREFIX)) return { path, reason: KEPT_REASON }
  try {
    const original = originalWorktreePath(commonDirectory, path)
    if (original) {
      const recover = () => recoverInterruptedRemoval(repoRoot, original, path, dryRun)
      const stayed = dryRun ? recover() : withWorktreeCreateLock(repoRoot, recover)
      if (stayed) return stayed
    }
    const reason = dryRun ? null : deleteEntry(area, entry)
    return reason ? { path, reason } : null
  } catch (error) {
    return { path, reason: errorText(error) }
  }
}

export function deletePendingRemovals(
  repoRoot: string,
  { dryRun = false, nowMs = Date.now() }: { dryRun?: boolean; nowMs?: number } = {},
): { deleted: number; stayed: StayedRemoval[]; wouldDelete: string[] } {
  const result = {
    deleted: 0,
    stayed: [] as StayedRemoval[],
    wouldDelete: [] as string[],
  }
  let area = repoRoot
  try {
    const commonDirectory = gitCommonDirectory(repoRoot)
    area = removalArea(commonDirectory)
    if (!areaExists(area)) return result
    for (const entry of readdirSync(area).sort()) {
      const path = join(area, entry)
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat || nowMs - stat.ctimeMs < PENDING_MINIMUM_AGE_MS) continue
      const stayed = retryPendingEntry(repoRoot, commonDirectory, area, entry, dryRun)
      if (stayed) result.stayed.push(stayed)
      else if (dryRun) result.wouldDelete.push(path)
      else result.deleted++
    }
  } catch (error) {
    result.stayed.push({ path: area, reason: errorText(error) })
  }
  return result
}
