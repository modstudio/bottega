// concern: recognition of folders no longer registered as git worktrees
/** Establishes both that project Git forgot a folder and that its local pointer is dead. */

import { existsSync, lstatSync, readFileSync, realpathSync, type Stats } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { gitResult } from '../git/git-environment.ts'

export type UnregisteredWorktreeResult =
  | { kind: 'unregistered'; unregistered: true }
  | { kind: 'registered'; unregistered: false; reason: string }
  | { kind: 'live-pointer'; unregistered: false; reason: string }
  | { kind: 'unobservable'; unregistered: false; reason: string }

function comparablePath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function deadGitPointer(
  treePath: string,
): { kind: 'dead' | 'live-pointer' | 'unobservable'; reason: string } {
  const gitPath = join(treePath, '.git')
  let metadata: Stats
  try {
    metadata = lstatSync(gitPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { kind: 'dead', reason: '.git is absent' }
    return {
      kind: 'unobservable',
      reason: `.git cannot be inspected: ${String((error as Error).message ?? error)}`,
    }
  }
  if (!metadata.isFile())
    return { kind: 'live-pointer', reason: '.git is a directory or is not a regular file' }
  try {
    const match = /^gitdir:\s*(.+)\s*$/m.exec(readFileSync(gitPath, 'utf8'))
    if (!match)
      return { kind: 'live-pointer', reason: '.git does not contain a gitdir pointer' }
    const target = match[1]!
    const gitdir = isAbsolute(target) ? target : resolve(treePath, target)
    return existsSync(gitdir)
      ? { kind: 'live-pointer', reason: `.git points to live gitdir ${gitdir}` }
      : { kind: 'dead', reason: `.git points to missing gitdir ${gitdir}` }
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
  let listedPaths = input.listedPaths
  if (!listedPaths) {
    const listed = gitResult(['worktree', 'list', '--porcelain'], input.projectPath)
    if (!listed.ok)
      return {
        kind: 'unobservable',
        unregistered: false,
        reason: `the worktree listing of ${input.projectPath} could not be read: ${listed.stderr.trim() || 'git failed'}`,
      }
    listedPaths = listed.stdout
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length))
  }
  const tree = comparablePath(input.treePath)
  if (listedPaths.some((path) => comparablePath(path) === tree))
    return {
      kind: 'registered',
      unregistered: false,
      reason: `git registers ${input.treePath}`,
    }
  const pointer = deadGitPointer(input.treePath)
  return pointer.kind === 'dead'
    ? { kind: 'unregistered', unregistered: true }
    : { kind: pointer.kind, unregistered: false, reason: pointer.reason }
}
