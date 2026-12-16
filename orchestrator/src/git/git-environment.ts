// concern: git-environment
/**
 * Knows hermetic git invocation, git object/worktree environments, primitives,
 * and branch-ref observation. Must not know lifecycle policy, run state,
 * databases, routing, transports, or contracts.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { startBoundedSync, startBoundedSyncBytes } from '../../../shared/bounded-process.ts'
import { BoundExceededError } from '../../../shared/call-budgets.ts'
import {
  mainCheckoutOf,
  scrubbedGitEnv,
  borrowedCheckoutOf as sharedBorrowedCheckoutOf,
  gitToplevel as sharedGitToplevel,
} from '../../../shared/git.ts'
import { nulPathListArgs, splitNulPaths } from '../../../shared/git-path-list.ts'
import type { CannotTell } from '../../../shared/lineage-answer.ts'
import { cannotTell, type LineageGitRunner } from '../../../shared/lineage-git.ts'
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'
import { runWithGitFetchRetry } from './fetch-retry.ts'

const LINKED_WORKTREE_REMEDY = 'work from a linked git worktree of this repository'

/**
 * A MISSING WORKING DIRECTORY IS NOT A MISSING GIT.
 *
 * `Bun.spawnSync` reports a cwd that does not exist as
 * `ENOENT: posix_spawn 'git'`, which reads as "git is not installed" and sent a
 * real debugging session looking for a PATH problem that did not exist. Every
 * call here therefore checks the directory first and answers for itself.
 *
 * It matters because the normal case IS a missing directory: `bottega run discard` on
 * a worktree somebody already deleted by hand, or on a scratch repository that
 * has since been cleaned up.
 */
function cwdMissing(cwd: string): boolean {
  return !existsSync(cwd)
}

/** Resolve linked-worktree metadata without invoking git (git itself uses this environment). */
function linkedWorktreePaths(cwd: string): {
  gitDir: string
  commonDir: string
} | null {
  const dotGit = join(cwd, '.git')
  if (!existsSync(dotGit)) return null
  let pointer: string
  try {
    pointer = readFileSync(dotGit, 'utf8').trim()
  } catch {
    return null
  }
  if (!pointer.startsWith('gitdir: ')) return null
  const gitDir = realpathSync(resolve(cwd, pointer.slice('gitdir: '.length)))
  const commonDir = realpathSync(
    resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim()),
  )
  const worktrees = realpathSync(join(commonDir, 'worktrees'))
  if (dirname(gitDir) !== worktrees) {
    throw new RefusalError(
      refusal(
        'git.writable-dir-not-one-worktree',
        `refusing writable git directory ${gitDir}: expected one worktree below ${worktrees}`,
        { kind: 'edit', text: LINKED_WORKTREE_REMEDY },
      ),
    )
  }
  return { gitDir, commonDir }
}

function commonGitDir(cwd: string): string | null {
  const linked = linkedWorktreePaths(cwd)
  if (linked) return linked.commonDir
  const configured = gitConfigOk(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd)
  if (!configured) return null
  try {
    return realpathSync(resolve(cwd, configured))
  } catch {
    return null
  }
}

/** Drop a worker's repository routing before deriving routing for the target checkout. */
export function targetGitEnvironment(_cwd: string): NodeJS.ProcessEnv {
  const env = scrubbedGitEnv()
  // Operational git must not inherit a worker GIT_CONFIG_GLOBAL (hooksPath,
  // worker identity). Delete rather than /dev/null: landing commits keep
  // the user's ~/.gitconfig identity.
  delete env.GIT_CONFIG_GLOBAL
  delete env.GIT_CONFIG_SYSTEM
  delete env.GIT_CONFIG_NOSYSTEM
  return env
}

export type GitRefObservation =
  | { outcome: 'present' | 'absent' }
  | { outcome: 'failed'; detail: string }

/** Observe one exact ref without treating an unusable repository as an absent ref. */
export function observeGitRef(cwd: string, ref: string): GitRefObservation {
  if (cwdMissing(cwd)) return { outcome: 'failed', detail: `${cwd} does not exist` }
  const result = startBoundedSync(['git', 'rev-parse', '--verify', '--quiet', ref], {
    budget: 'git-plumbing',
    cwd,
    env: targetGitEnvironment(cwd),
  })
  if (result.exitCode === 0) return { outcome: 'present' }
  if (result.exitCode === 1) return { outcome: 'absent' }
  return {
    outcome: 'failed',
    detail: result.stderr.trim() || `git exited ${result.exitCode}`,
  }
}

/** A git invocation that throws with git's own words rather than a bare code. */
function git(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = targetGitEnvironment(cwd),
  failureContext = '',
): string {
  if (cwdMissing(cwd)) throw new Error(`git ${args[0]}: ${cwd} does not exist`)
  const p = runWithGitFetchRetry(['git', ...args], () => {
    const result = startBoundedSync(['git', ...args], {
      budget: 'git-plumbing',
      cwd,
      env,
    })
    return {
      result,
      succeeded: result.exitCode === 0,
      stderr: result.stderr.trim() || `exit ${result.exitCode}`,
    }
  })
  if (p.exitCode !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed${failureContext}: ${p.stderr.trim() || `exit ${p.exitCode}`}`,
    )
  }
  return p.stdout.trim()
}

/** Return the path currently checking out a local branch, if any. */
export function checkedOutWorktree(repoRoot: string, branch: string): string | null {
  let path: string | null = null
  for (const line of git(['worktree', 'list', '--porcelain'], repoRoot).split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length)
    else if (line === `branch refs/heads/${branch}`) return path
    else if (!line) path = null
  }
  return null
}

/** Read Git's stable worktree inventory, refusing when Git cannot provide it. */
export function worktreeListPorcelain(repoRoot: string): string {
  return git(['worktree', 'list', '--porcelain'], repoRoot)
}

/** Read the NUL-delimited stable worktree inventory used by lifecycle adoption. */
export function worktreeListPorcelainZ(repoRoot: string): string {
  return git(['worktree', 'list', '--porcelain', '-z'], repoRoot)
}

/** Same, but a failure is an answer rather than an error. */
function gitOk(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = targetGitEnvironment(cwd),
): string | null {
  if (cwdMissing(cwd)) return null
  const p = startBoundedSync(['git', ...args], {
    budget: 'git-plumbing',
    cwd,
    env,
  })
  return p.exitCode === 0 ? p.stdout.trim() : null
}

/** Git's stdout with no trim, and an explicit failure rather than an empty string. */
function gitResult(
  args: string[],
  cwd: string,
  options: { env?: NodeJS.ProcessEnv; input?: Uint8Array } = {},
): { ok: boolean; stdout: string; stderr: string } {
  if (cwdMissing(cwd)) return { ok: false, stdout: '', stderr: `${cwd} does not exist` }
  try {
    const p = startBoundedSync(['git', ...args], {
      // Its callers include whole-patch reads (worktree extraction, reader patches).
      budget: 'git-object',
      cwd,
      env: options.env ?? targetGitEnvironment(cwd),
      stdin: options.input,
    })
    return {
      ok: p.exitCode === 0,
      stdout: p.stdout,
      stderr: p.stderr.trim() || (p.exitCode === 0 ? '' : `exit ${p.exitCode}`),
    }
  } catch (error) {
    if (error instanceof BoundExceededError) throw error
    return {
      ok: false,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    }
  }
}

/** Measure the checkout's complete visible content without touching its index. */
export function contentTree(cwd: string): string {
  return withTemporaryGitIndex(
    cwd,
    ({ git }) => {
      git(['add', '-A', '.'])
      return git(['write-tree'])
    },
    ' while measuring content tree',
  )
}

export type TemporaryIndexGit = {
  git(args: string[]): string
  gitOk(args: string[]): string | null
  gitRaw(args: string[]): string
}

export type PreparedTemporaryGitIndex = TemporaryIndexGit & {
  environment: { GIT_INDEX_FILE: string }
  remove(): void
}

/** Seed an explicitly located disposable index for use by a long-lived child process. */
export function prepareTemporaryGitIndex(input: {
  cwd: string
  seedTree: string
  indexPath: string
  stageWorkingTree?: boolean
  failureContext?: string
}): PreparedTemporaryGitIndex {
  rmSync(input.indexPath, { force: true })
  rmSync(`${input.indexPath}.lock`, { force: true })
  const gitEnvironment: Record<string, string> = {}
  for (const [name, value] of Object.entries(targetGitEnvironment(input.cwd))) {
    if (value !== undefined) gitEnvironment[name] = value
  }
  gitEnvironment.GIT_INDEX_FILE = input.indexPath
  git(['read-tree', input.seedTree], input.cwd, gitEnvironment, input.failureContext)
  if (input.stageWorkingTree) {
    git(['add', '-A', '--'], input.cwd, gitEnvironment, input.failureContext)
  }
  return {
    environment: { GIT_INDEX_FILE: input.indexPath },
    git: (args) => git(args, input.cwd, gitEnvironment, input.failureContext),
    gitOk: (args) => gitOk(args, input.cwd, gitEnvironment),
    gitRaw: (args) => gitRaw(args, input.cwd, gitEnvironment),
    remove: () => {
      rmSync(input.indexPath, { force: true })
      rmSync(`${input.indexPath}.lock`, { force: true })
    },
  }
}

/** Run git against a seeded disposable index and remove it after every outcome. */
export function withTemporaryGitIndex<T>(
  cwd: string,
  action: (git: TemporaryIndexGit) => T,
  failureContext = '',
): T {
  const temporary = join(tmpdir(), `orch-index-${process.pid}-${randomUUID()}`)
  mkdirSync(temporary, { recursive: true })
  const prepared = prepareTemporaryGitIndex({
    cwd,
    seedTree: 'HEAD',
    indexPath: join(temporary, 'index'),
    failureContext,
  })
  try {
    return action(prepared)
  } finally {
    prepared.remove()
    rmSync(temporary, { recursive: true, force: true })
  }
}

/** Changed paths between a review base and a commit or measured content tree. */
export function reviewChangedPaths(cwd: string, base: string, inputTree: string): string[] {
  const args = nulPathListArgs(['diff', '--name-only', `${base}..${inputTree}`])
  const p = startBoundedSync(['git', '-C', cwd, ...args], {
    budget: 'git-plumbing',
    env: targetGitEnvironment(cwd),
  })
  if (p.exitCode !== 0) {
    throw new Error(
      `could not measure explicit review paths with git ${args.join(' ')}: ` +
        (p.stderr.trim() || `exit ${p.exitCode}`),
    )
  }
  return splitNulPaths(p.stdout)
}

/** Read repository configuration without inheriting the worker config we return below. */
function gitConfigOk(args: string[], cwd: string): string | null {
  if (cwdMissing(cwd)) return null
  const p = startBoundedSync(['git', ...args], {
    budget: 'git-plumbing',
    cwd,
    env: { ...targetGitEnvironment(cwd), GIT_CONFIG_COUNT: '0' },
  })
  return p.exitCode === 0 ? p.stdout.trim() : null
}

/**
 * Git's output with NOT ONE BYTE CHANGED.
 *
 * A patch is a byte-exact artifact: `git apply` reads trailing newlines as
 * part of the hunk, so trimming one turns a valid patch into `corrupt patch at
 * line 301`. That is not hypothetical — `bottega run diff 638 > p && git apply p`
 * failed exactly that way on the first real implementation run, while the same
 * diff taken straight from git applied cleanly, because `gitOk` trims and a
 * diff is the one thing here that must not be tidied.
 *
 * Kept beside `gitOk` rather than replacing it: trimming is right for a branch
 * name or a commit id, where a stray newline is noise. It is only wrong for
 * content.
 */
function gitRaw(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = targetGitEnvironment(cwd),
): string {
  if (cwdMissing(cwd)) return ''
  const p = startBoundedSync(['git', ...args], {
    budget: 'git-object',
    cwd,
    env,
  })
  return p.exitCode === 0 ? p.stdout : ''
}

/** Run git with byte-exact stdin, used to carry a working tree as a patch. */
function gitInput(args: string[], cwd: string, input: Uint8Array): void {
  if (cwdMissing(cwd)) throw new Error(`git ${args[0]}: ${cwd} does not exist`)
  const p = startBoundedSync(['git', ...args], {
    budget: 'git-plumbing',
    cwd,
    env: targetGitEnvironment(cwd),
    stdin: input,
  })
  if (p.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${p.stderr.trim() || `exit ${p.exitCode}`}`)
  }
}

/** Byte-exact git output where failure must stop setup rather than look empty. */
function gitBytes(args: string[], cwd: string): Buffer {
  if (cwdMissing(cwd)) throw new Error(`git ${args[0]}: ${cwd} does not exist`)
  const p = startBoundedSyncBytes(['git', ...args], {
    budget: 'git-object',
    cwd,
    env: targetGitEnvironment(cwd),
  })
  if (p.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${p.stderr.trim() || `exit ${p.exitCode}`}`)
  }
  return Buffer.from(p.stdout)
}

/**
 * The MAIN checkout, not this tree's own root.
 *
 * `--show-toplevel` from a worktree answers that worktree. Creating the next
 * one relative to it nests `orch-N` under the caller's tree, which is how an
 * one session lost a day: it ran orchestrator from
 * `.../application/.claude/worktrees/AB-2581`, the project's script put the
 * new tree at the checkout root, and orchestrator looked for it at
 * `AB-2581/.claude/worktrees/orch-657`. `--git-common-dir` is the main
 * `.git`; the working tree sits next to it.
 */
export function repoRootOf(cwd: string): string | null {
  return mainCheckoutOf(cwd, targetGitEnvironment(cwd))
}

/** Absolute, untruncated toplevel of this checkout, or null when git cannot answer. */
export function gitToplevel(cwd: string): string | null {
  return sharedGitToplevel(cwd)
}

/** Whether git interprets this revision expression relative to a worktree's own HEAD. */
export function isWorktreeRelativeRef(ref: string): boolean {
  return /^(?:HEAD(?:$|[~^]|@\{)|@(?:$|[~^]|\{))/.test(ref)
}

export function resolveBase(cwd: string, ref: string): string {
  const repoRoot = repoRootOf(cwd)
  if (!repoRoot) throw new Error(`not a git repository: ${cwd}`)
  const resolutionRoot = isWorktreeRelativeRef(ref)
    ? git(['rev-parse', '--show-toplevel'], cwd)
    : repoRoot
  return git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], resolutionRoot)
}

/** The main checkout whose objects this independent clone borrows, if any. */
export function borrowedCheckoutOf(cwd: string): string | null {
  return sharedBorrowedCheckoutOf(cwd)
}

/**
 * The metadata directory belonging to THIS linked worktree, and no other git state.
 *
 * A writing worker needs its index so `git add`/`git rm`-aware gates can run,
 * but granting the common `.git` directory would also expose refs, objects and
 * the main checkout's config. Resolve the linked-worktree pointers, then require the
 * result to be one immediate child of the common directory's `worktrees/`.
 */
export function worktreeGitDir(cwd: string): string {
  const paths = linkedWorktreePaths(cwd)
  if (!paths)
    throw new RefusalError(
      refusal(
        'git.writable-dir-not-linked-worktree',
        `refusing writable git directory: ${cwd} is not a linked worktree`,
        { kind: 'edit', text: LINKED_WORKTREE_REMEDY },
      ),
    )
  return paths.gitDir
}

export {
  commonGitDir,
  cwdMissing,
  git,
  gitBytes,
  gitConfigOk,
  gitInput,
  gitOk,
  gitRaw,
  gitResult,
  linkedWorktreePaths,
}

/** Read bounded git context without allowing observation failure to fail a run. */
export function gitContext(cwd: string, ...args: string[]): string | null {
  try {
    const p = startBoundedSync(['git', '-C', cwd, ...args], {
      budget: 'git-plumbing',
      env: targetGitEnvironment(cwd),
    })
    if (p.exitCode !== 0) return null
    const value = p.stdout.trim()
    return value ? value.slice(0, 200) : null
  } catch {
    return null
  }
}

export type GitBlobPrefixAnswer =
  | { kind: 'content'; content: string }
  | { kind: 'absent' }
  | CannotTell

const runGitObservation: LineageGitRunner = (cwd, args) => {
  try {
    const result = startBoundedSync(['git', ...args], {
      budget: args[0] === 'cat-file' ? 'git-object' : 'git-plumbing',
      cwd,
      env: targetGitEnvironment(cwd),
    })
    const stdout = result.stdout
    const stderr = result.stderr.trim()
    return {
      exitCode: result.exitCode,
      output: result.exitCode === 0 ? stdout : [stdout.trim(), stderr].filter(Boolean).join('\n'),
    }
  } catch (error) {
    return { exitCode: -1, output: error instanceof Error ? error.message : String(error) }
  }
}

/** Read a bounded file prefix without collapsing a missing path and an unreadable object. */
export function readGitBlobPrefix(
  cwd: string,
  commit: string,
  path: string,
  maxBytes: number,
  runner: LineageGitRunner = runGitObservation,
): GitBlobPrefixAnswer {
  const treeArgs = ['ls-tree', commit, '--', path]
  const tree = runner(cwd, treeArgs)
  if (tree.exitCode !== 0) return cannotTell(commit, path, treeArgs, tree)
  if (!tree.output.trim()) return { kind: 'absent' }

  const blobArgs = ['cat-file', 'blob', `${commit}:${path}`]
  const blob = runner(cwd, blobArgs)
  if (blob.exitCode !== 0) return cannotTell(commit, path, blobArgs, blob)
  return {
    kind: 'content',
    content: Buffer.from(blob.output).subarray(0, maxBytes).toString('utf8'),
  }
}

export type GitFirstParentAnswer =
  | { kind: 'found'; commit: string }
  | { kind: 'absent' }
  | CannotTell

/** Resolve the first parent while keeping a root commit distinct from an unreadable object. */
export function gitFirstParent(
  cwd: string,
  commit: string,
  runner: LineageGitRunner = runGitObservation,
): GitFirstParentAnswer {
  const args = ['rev-parse', `${commit}^@`]
  const result = runner(cwd, args)
  if (result.exitCode !== 0) return cannotTell(commit, 'first parent', args, result)
  const parent = result.output.trim().split(/\r?\n/).find(Boolean)
  return parent ? { kind: 'found', commit: parent } : { kind: 'absent' }
}

/** The first `maxBytes` of a file as it was at one commit, or null when unavailable. */
export function gitBlobPrefix(
  cwd: string,
  commit: string,
  path: string,
  maxBytes: number,
): string | null {
  const answer = readGitBlobPrefix(cwd, commit, path, maxBytes)
  return answer.kind === 'content' ? answer.content : null
}

export function branchOf(cwd: string): string | null {
  const branch = gitContext(cwd, 'rev-parse', '--abbrev-ref', 'HEAD')
  return branch && branch !== 'HEAD' ? branch : null
}
