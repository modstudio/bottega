// concern: gone-pointer tree work observation
/** Counts the uncommitted files in a directory that is no longer a git checkout. */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { nulPathListArgs, splitNulPaths } from '../../../shared/git-path-list.ts'
import { targetGitEnvironment } from '../git/git-environment.ts'
import { ORCH_RUN_MARKER } from './worktree-attribution.ts'

export type GoneTreeWork =
  | { kind: 'none' }
  | { kind: 'uncommitted'; files: number }
  | { kind: 'unreadable'; what: string }

/**
 * Compares the directory with the run branch tip (or the recorded base once the branch is gone)
 * through the main checkout and a throwaway index, never the tree's own `.git`. A step that
 * cannot run is unreadable, so the caller holds.
 */
export function observeGoneTreeWork(input: {
  treePath: string
  repoRoot: string
  branch: string | null
  baseCommit: string | null
}): GoneTreeWork {
  const scratch = mkdtempSync(join(tmpdir(), 'gone-tree-index-'))
  try {
    const env = { ...targetGitEnvironment(input.repoRoot), GIT_INDEX_FILE: join(scratch, 'index') }
    const budget = 'git-plumbing'
    const cwd = input.repoRoot
    const found = input.branch
      ? startBoundedSync(
          ['git', 'rev-parse', '--verify', '--quiet', `refs/heads/${input.branch}^{commit}`],
          { budget, cwd, env: env },
        )
      : null
    const tip = found?.exitCode === 0 ? found.stdout.trim() : input.baseCommit
    if (!tip) return { kind: 'unreadable', what: 'the run branch tip or recorded base commit' }
    if (startBoundedSync(['git', 'read-tree', tip], { budget, cwd, env: env }).exitCode !== 0)
      return { kind: 'unreadable', what: `commit ${tip} in ${input.repoRoot}` }
    const workEnv = { ...env, GIT_WORK_TREE: input.treePath }
    const changed = startBoundedSync(
      ['git', 'diff', ...nulPathListArgs(['--name-only', '--no-renames'])],
      {
        budget,
        cwd,
        env: workEnv,
      },
    )
    const untracked = startBoundedSync(
      ['git', 'status', '--porcelain', '-z', '--untracked-files=all'],
      {
        budget,
        cwd,
        env: workEnv,
      },
    )
    if (changed.exitCode !== 0 || untracked.exitCode !== 0)
      return { kind: 'unreadable', what: `the files in ${input.treePath}` }
    const paths = new Set(
      [
        ...splitNulPaths(changed.stdout),
        ...splitNulPaths(untracked.stdout)
          .filter((entry) => entry.startsWith('?? '))
          .map((entry) => entry.slice(3)),
      ].filter((path) => path !== ORCH_RUN_MARKER),
    )
    const files = paths.size
    return files === 0 ? { kind: 'none' } : { kind: 'uncommitted', files }
  } catch (error) {
    return { kind: 'unreadable', what: String((error as Error).message ?? error) }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
