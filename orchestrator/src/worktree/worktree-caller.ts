// concern: worktree-caller
import { cpSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { nulPathListArgs, splitNulPaths } from '../../../shared/git-path-list.ts'
import { git, gitBytes, gitInput, gitOk } from '../git/git-environment.ts'
import { projectAt } from '../project/projects.ts'
import { isAncestor } from '../lineage/lineage-git.ts'
import type { Worktree } from './worktree-types.ts'

export { isWorktreeRelativeRef, resolveBase } from '../git/git-environment.ts'

/** Keep fresh lookup at the caller; move failover lookup to a durable registered checkout. */
export function readOnlyBaseResolutionDirectory(
  callerCwd: string,
  automaticFailover: boolean,
  registeredProjectPath: string | null,
): string {
  return automaticFailover ? (registeredProjectPath ?? callerCwd) : callerCwd
}

/** Resolve a read-only snapshot in the directory selected for this dispatch kind. */
export function resolveReadOnlyBase(
  cwd: string,
  ref: string,
  automaticFailover = false,
  registeredProjectPath: string | null = null,
): string {
  const directory = readOnlyBaseResolutionDirectory(cwd, automaticFailover, registeredProjectPath)
  return git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], directory)
}

export type CarriedWorkingState = {
  /** The commit the tracked patch was computed against. */
  base: string
  /** Paths represented by the git patch applied to the new tree. */
  tracked: string[]
  /** Non-ignored untracked paths copied outside the patch. */
  untracked: string[]
}

export function shouldAssertCallerAncestry(carry: boolean, resume: boolean): boolean {
  return carry && !resume
}

/**
 * Refuse carried caller state whose HEAD does not descend from the tree's base.
 *
 * The assertion applies when caller state is carried into a new run because a
 * patch from a behind-or-diverged caller would revert the tree.
 */
export function assertCallerAncestry(cwd: string, worktree: Worktree): void {
  const callerHead = git(['rev-parse', 'HEAD'], cwd)
  const answer = isAncestor(cwd, worktree.base, callerHead)
  const remedy =
    `invariant: A resume is always possible on a stale checkout.\n` +
    `cleared by: update the caller checkout to descend from ${worktree.base}, or re-dispatch without --carry`
  if (answer.kind === 'cannot-tell') {
    throw new Error(`${answer.reason}; establish it with ${answer.establishingCommand}\n${remedy}`)
  }
  if (answer.kind === 'no') {
    throw new Error(
      `caller HEAD ${callerHead} is behind or diverged from the tree's base ${worktree.base}; ` +
        `update the caller checkout so its HEAD descends from the tree's base, then retry\n` +
        remedy,
    )
  }
}

export type CallerDrift = { callerHead: string; base: string; baseRef: string; cannotTell?: string }

/**
 * The landing branch's upstream ref, as it stands locally and never fetched.
 *
 * ONE READER, because two callers ask this one question: `callerDrift` previews
 * the floor a project tool would choose, and the trunk base choice compares the
 * caller's trunk with it. A branch that configures no upstream answers
 * `origin/<landingBranch>`, and that fallback belongs here where both paths get
 * it.
 */
export function landingUpstreamRef(directory: string, landingBranch: string): string {
  return (
    gitOk(['rev-parse', '--abbrev-ref', `${landingBranch}@{upstream}`], directory) ??
    `origin/${landingBranch}`
  )
}

/**
 * Detect the ancestry mismatch before a repository run is dispatched.
 *
 * Project-owned worktree creation may choose a fresher floor than the caller's
 * checkout. For a recipe that floor is declared directly. A command-based tool
 * owns the choice, so its best pre-creation proxy is the registered trunk's
 * upstream: that is the ref fetch advances while leaving the caller behind.
 * Plain git worktrees need no preview because their default floor is HEAD.
 */
export function callerDrift(cwd: string, baseRef?: string): CallerDrift | null {
  const project = projectAt(cwd)
  const tool = project?.settings.worktree
  if (!project || !tool) return null

  let ref = baseRef
  if (!ref && tool.recipe?.baseRef) ref = tool.recipe.baseRef
  if (!ref && tool.create) {
    const trunk = project.settings.trunk ?? gitOk(['symbolic-ref', '--short', 'HEAD'], project.path)
    if (!trunk) return null
    ref = landingUpstreamRef(project.path, trunk)
  }
  if (!ref) return null

  const base = gitOk(['rev-parse', '--verify', ref], project.path)
  const callerHead = gitOk(['rev-parse', 'HEAD'], cwd)
  if (!base || !callerHead) return null
  const answer = isAncestor(cwd, base, callerHead)
  if (answer.kind === 'yes') return null
  return {
    callerHead,
    base,
    baseRef: ref,
    ...(answer.kind === 'cannot-tell'
      ? { cannotTell: `${answer.reason}; establish it with ${answer.establishingCommand}` }
      : {}),
  }
}

/** Non-ignored uncommitted paths, including untracked files. False if git cannot answer. */
export function checkoutHasUncommittedWork(cwd: string): boolean {
  return Boolean(gitOk(['status', '--porcelain', '--untracked-files=all'], cwd))
}

/** Select canonical paths for listed worktrees other than the caller's own. */
export function otherWorktreePaths(
  porcelain: string,
  callerPath: string,
  canonicalize: (path: string) => string,
): string[] {
  const canonicalCaller = canonicalize(callerPath)
  const paths: string[] = []
  for (const line of porcelain.split('\n')) {
    if (!line.startsWith('worktree ')) continue
    try {
      const path = canonicalize(line.slice('worktree '.length))
      if (path !== canonicalCaller) paths.push(path)
    } catch {
      // A path that cannot be resolved cannot contain an existing source path.
    }
  }
  return paths
}

export function carryWorkingState(cwd: string, worktree: Worktree): CarriedWorkingState {
  assertCallerAncestry(cwd, worktree)

  const patch = gitBytes(['diff', '--binary', '--full-index', worktree.base, '--'], cwd)
  const tracked = splitNulPaths(
    gitBytes(nulPathListArgs(['diff', '--name-only', worktree.base, '--']), cwd).toString(),
  )
  if (patch.byteLength)
    gitInput(['apply', '--binary', '--whitespace=nowarn', '-'], worktree.path, patch)

  const untracked = splitNulPaths(
    gitBytes(nulPathListArgs(['ls-files', '--others', '--exclude-standard']), cwd).toString(),
  )
  const otherWorktrees = otherWorktreePaths(
    gitOk(['worktree', 'list', '--porcelain'], cwd) ?? '',
    cwd,
    realpathSync,
  )
  const copied: string[] = []
  for (const relative of untracked) {
    const source = join(cwd, relative)
    const absoluteSource = realpathSync(source)
    if (
      otherWorktrees.some(
        (path) => absoluteSource === path || path.startsWith(`${absoluteSource}/`),
      )
    ) {
      continue
    }
    const destination = join(worktree.path, relative)
    mkdirSync(dirname(destination), { recursive: true })
    cpSync(source, destination, { recursive: true, force: true, verbatimSymlinks: true })
    copied.push(relative)
  }
  return { base: worktree.base, tracked, untracked: copied }
}

/**
 * Build a worktree from a declaration, doing what a project's script would.
 *
 * Torn down on ANY failure, and that is not tidiness. A half-provisioned tree —
 * dependencies installed, database missing — is the single worst outcome here:
 * a worker runs the suite in it, the suite passes against nothing, and the run
 * comes back green. Better no worktree and a named failure.
 */
