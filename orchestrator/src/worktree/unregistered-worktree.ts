// concern: recognition of folders no longer registered as git worktrees
/** Establishes both that project Git forgot a folder and that its local pointer is dead. */

import { lstatSync, readFileSync, realpathSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { gitResult } from '../git/git-environment.ts'

export type GitWorktreeListing =
  | { ok: true; paths: readonly string[] }
  | { ok: false; reason: string }

export type UnregisteredWorktreeResult =
  | { kind: 'unregistered' }
  | { kind: 'registered'; reason: string }
  | { kind: 'live-pointer'; reason: string }
  | { kind: 'foreign'; reason: string; repositoryPath: string }
  | { kind: 'unobservable'; reason: string }

function comparablePath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

export function listGitWorktreePaths(projectPath: string): GitWorktreeListing {
  const listed = gitResult(['worktree', 'list', '--porcelain'], projectPath)
  if (!listed.ok)
    return {
      ok: false,
      reason: `the worktree listing of ${projectPath} could not be read: ${listed.stderr.trim() || 'git failed'}`,
    }
  return {
    ok: true,
    paths: listed.stdout
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length)),
  }
}

function gitCommonDirectory(gitdir: string, cwd: string): string | null {
  const result = gitResult(['--git-dir', gitdir, 'rev-parse', '--git-common-dir'], cwd)
  if (!result.ok) return null
  const value = result.stdout.trim()
  return comparablePath(isAbsolute(value) ? value : resolve(cwd, value))
}

function projectCommonDirectory(projectPath: string): string | null {
  const result = gitResult(['rev-parse', '--git-common-dir'], projectPath)
  if (!result.ok) return null
  const value = result.stdout.trim()
  return comparablePath(isAbsolute(value) ? value : resolve(projectPath, value))
}

function repositoryPath(commonDirectory: string): string {
  return basename(commonDirectory) === '.git' ? dirname(commonDirectory) : commonDirectory
}

function gitPointer(
  treePath: string,
  projectPath: string,
):
  | { kind: 'dead' }
  | { kind: 'live-pointer'; reason: string }
  | { kind: 'foreign'; reason: string; repositoryPath: string }
  | { kind: 'unobservable'; reason: string } {
  const gitPath = join(treePath, '.git')
  let metadata: Stats
  try {
    metadata = lstatSync(gitPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'dead' }
    return {
      kind: 'unobservable',
      reason: `.git cannot be inspected: ${String((error as Error).message ?? error)}`,
    }
  }
  if (!metadata.isFile())
    return { kind: 'live-pointer', reason: '.git is a directory or is not a regular file' }
  try {
    const match = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(gitPath, 'utf8'))
    if (!match) return { kind: 'live-pointer', reason: '.git does not contain a gitdir pointer' }
    const target = match[1]!
    const gitdir = isAbsolute(target) ? target : resolve(treePath, target)
    try {
      lstatSync(gitdir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'dead' }
      return {
        kind: 'unobservable',
        reason: `gitdir ${gitdir} cannot be inspected: ${String((error as Error).message ?? error)}`,
      }
    }
    const pointerCommon = gitCommonDirectory(gitdir, treePath)
    const projectCommon = projectCommonDirectory(projectPath)
    if (!pointerCommon || !projectCommon)
      return {
        kind: 'unobservable',
        reason: `the git common directory for ${gitdir} or ${projectPath} could not be read`,
      }
    if (pointerCommon !== projectCommon) {
      const owner = repositoryPath(pointerCommon)
      return {
        kind: 'foreign',
        repositoryPath: owner,
        reason: `.git belongs to repository ${owner}`,
      }
    }
    return { kind: 'live-pointer', reason: `.git points into project gitdir ${gitdir}` }
  } catch (error) {
    return {
      kind: 'unobservable',
      reason: `.git cannot be read: ${String((error as Error).message ?? error)}`,
    }
  }
}

export function unregisteredWorktree(input: {
  projectPath: string
  treePath: string
  listedPaths?: readonly string[]
}): UnregisteredWorktreeResult {
  const listing = input.listedPaths
    ? { ok: true as const, paths: input.listedPaths }
    : listGitWorktreePaths(input.projectPath)
  if (!listing.ok) return { kind: 'unobservable', reason: listing.reason }
  const tree = comparablePath(input.treePath)
  if (listing.paths.some((path) => comparablePath(path) === tree))
    return { kind: 'registered', reason: `git registers ${input.treePath}` }
  const pointer = gitPointer(input.treePath, input.projectPath)
  return pointer.kind === 'dead' ? { kind: 'unregistered' } : pointer
}
