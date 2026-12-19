// concern: dispatch-preflight
/**
 * Knows the job catalogue, project register, worktree recipe, and recorded
 * worktree paths. Must not know transports, routing, or contracts.
 */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { MachineLevel } from '../../../shared/machine-config.ts'
import { refusal as refusalValue } from '../../../shared/refusal.ts'
import { db } from '../database/db.ts'
import { realpathOrSpelled } from '../git/checkout-identity.ts'
import {
  borrowedCheckoutOf,
  gitContext,
  gitToplevel,
  linkedWorktreePaths,
  repoRootOf,
} from '../git/git-environment.ts'
import { job } from '../jobs/jobs.ts'
import { resolveLens } from '../lens/lenses.ts'
import { DEFAULT_TASK_KEY_PATTERN } from '../project/project-settings.ts'
import {
  assertMainCheckoutClean,
  assertRegisterBranches,
  type Project,
  projectAt,
  projectByName,
  resolvedWorktreeTool,
  validateStoredProjectSettings,
} from '../project/projects.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  implicitReviewRefusal,
  measureImplicitReviewTarget,
  resolveReviewTarget,
  takesReviewTarget,
} from '../review/review-target.ts'
import { resolveBase } from '../worktree/worktree-caller.ts'
import { createCommandExists } from '../worktree/worktree-preflight.ts'
import { projectSeedPreflight, validateProjectSeed } from '../worktree/worktree-seed.ts'
import { createHasPlaceholder } from '../worktree/worktree-template.ts'

const MAX_DEPTH = 1
export const depth = () => Number(process.env.BOTTEGA_DEPTH ?? 0)

export type InstallLevelDispatchDecision = { kind: 'allow' } | { kind: 'refuse'; message: string }

export function installLevelDispatchDecision(
  level: MachineLevel,
  jobName: string,
): InstallLevelDispatchDecision {
  if (level === 'full') return { kind: 'allow' }
  return {
    kind: 'refuse',
    message: `cannot start ${jobName}: this machine's install level is record, and starting a run needs worker agents; cleared by: ${PLATFORM_SLUG} machine setup --level full`,
  }
}

/** Stable lens question and exclusions for a findings dispatch that named --lens. */
export function resolvedFindingsLens(
  findings: boolean | undefined,
  lensId: string | undefined,
  projectName: string | null,
): { question: string; excludes: string } | null {
  if (!findings || !lensId) return null
  const resolved = resolveLens(lensId, projectName)
  return resolved ? { question: resolved.question, excludes: resolved.excludes } : null
}

const warnedMainCheckouts = new Set<string>()

export function sourceIsRegisteredMain(input: {
  sourceToplevel: string | null
  sourceRepoRoot: string | null
  borrowedFromMain: string | null
  registeredMainPath: string
}): boolean {
  if (input.sourceToplevel === input.registeredMainPath) return true
  if (
    input.sourceRepoRoot === input.registeredMainPath ||
    input.borrowedFromMain === input.registeredMainPath
  ) {
    return false
  }
  return true
}

function sourceIsMainCheckout(cwd: string, registeredMainPath: string): boolean {
  const registeredMain = realpathOrSpelled(registeredMainPath)
  const sourceToplevel = gitToplevel(cwd)
  const realpath = (path: string | null): string | null =>
    path === null ? null : realpathOrSpelled(path)
  return sourceIsRegisteredMain({
    sourceToplevel: realpath(sourceToplevel),
    sourceRepoRoot: realpath(repoRootOf(cwd)),
    borrowedFromMain: realpath(sourceToplevel ? borrowedCheckoutOf(sourceToplevel) : null),
    registeredMainPath: registeredMain,
  })
}

function assertSourceMainCheckoutClean(
  cwd: string,
  project: Pick<Project, 'name' | 'path' | 'settings'>,
  resume: boolean,
): void {
  if (
    project.settings.requireCleanMain === false ||
    resume ||
    !sourceIsMainCheckout(cwd, project.path)
  ) {
    return
  }
  const warning = assertMainCheckoutClean(project)
  if (warning) warnMainCheckoutUntracked(project.path, warning)
}

function assertImplicitReviewTarget(input: {
  jobName: string
  findings: boolean | undefined
  cwd: string
  reviewRef: string | undefined
  hasResolvedReviewTarget: boolean
  rowAlreadyReserved: boolean
  carry: boolean
  callerChoseCwd: boolean
}): void {
  if (
    !input.findings ||
    !takesReviewTarget(input.jobName) ||
    input.reviewRef !== undefined ||
    input.hasResolvedReviewTarget ||
    input.rowAlreadyReserved
  ) {
    return
  }
  const refusal = implicitReviewRefusal({
    ...(measureImplicitReviewTarget(input.cwd, input.carry) ?? {
      changedPathCount: null,
      carry: input.carry,
      trunk: '',
      base: '',
      head: '',
      measuredCwd: input.cwd,
    }),
    callerChoseCwd: input.callerChoseCwd,
  })
  if (refusal) throw new Error(refusal)
}

export function callerCheckoutFacts(cwd: string): {
  repoRoot: string | null
  registeredProjectPath: string | null
  linkedWorktree: boolean
  borrowedCheckout: boolean
} {
  const checkoutRoot = gitContext(cwd, 'rev-parse', '--show-toplevel')
  const repoRoot = repoRootOf(cwd)
  return {
    repoRoot,
    registeredProjectPath: projectAt(repoRoot ?? cwd)?.path ?? null,
    linkedWorktree: checkoutRoot !== null && linkedWorktreePaths(checkoutRoot) !== null,
    borrowedCheckout: checkoutRoot !== null && borrowedCheckoutOf(checkoutRoot) !== null,
  }
}

function warnMainCheckoutUntracked(path: string, warning: string): void {
  if (warnedMainCheckouts.has(path)) return
  warnedMainCheckouts.add(path)
  console.error(warning)
}

function delegationDepthRefusal(delegationDepth: number): RefusalError {
  return new RefusalError(
    refusalValue(
      'dispatch.delegation-depth-limit',
      `refusing to delegate at depth ${delegationDepth}: this process is itself a delegated agent`,
      {
        kind: 'edit',
        text: 'answer the question with the tools you have, or hand it back to the caller',
      },
    ),
  )
}

/**
 * Everything knowable BEFORE a row exists, checked where no row exists yet.
 *
 * Shared with `detach()`, which claims its placeholder row before the worker
 * process starts — so a precondition checked only inside `run()` still leaves a
 * row behind, and routing reads it as a failure. That happened twice: a
 * forgotten `--seed` was charged to codex as an implementation it could not
 * manage, and a depth refusal left two `(pending)` rows that later went stale.
 *
 * The rule this restores is already written at the top of `run()`: a run that
 * should not exist should not leave a row behind.
 */
export function preflight(
  jobName: string,
  cwd: string,
  seed?: string,
  key?: string,
  baseRef?: string,
  reusesWorktree = false,
  seedAlreadyValidated = false,
  lens?: string,
  reviewRef?: string,
  carry = false,
  repo?: string,
  hasResolvedReviewTarget = false,
  callerChoseCwd = false,
): string | undefined {
  if (depth() >= MAX_DEPTH) {
    throw delegationDepthRefusal(depth())
  }
  const named = repo?.trim() ? projectByName(repo) : projectAt(cwd)
  if (named) assertSourceMainCheckoutClean(cwd, named, reusesWorktree)
  const j = job(jobName)
  resolveReviewTarget(jobName, cwd, reviewRef, carry)
  const writesJob = Boolean(j.needs.writesRepo)
  if (j.findings && !lens?.trim()) {
    throw new Error(
      `${jobName} produces review findings and requires a stable lens identity.\n  --lens <id>`,
    )
  }
  if (!j.findings && lens !== undefined) {
    throw new Error('--lens is only valid for jobs whose output is review findings')
  }
  if (lens && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(lens)) {
    throw new Error(`lens "${lens}" must be a lowercase stable id of at most 64 characters`)
  }
  if (lens) {
    resolveLens(lens, repo ?? projectAt(cwd)?.name ?? null)
  }
  assertImplicitReviewTarget({
    jobName,
    findings: j.findings,
    cwd,
    reviewRef,
    hasResolvedReviewTarget,
    rowAlreadyReserved: seedAlreadyValidated,
    carry,
    callerChoseCwd,
  })
  const repoRoot = repoRootOf(cwd)
  if (jobName === 'review-lens' && repoRoot === null) {
    throw new Error(
      `a review lens reads a change, and ${cwd} is not inside a git checkout, so there is no change to read.\n` +
        `Run it from the checkout that holds the change.`,
    )
  }
  // The key belongs to the branch of a newly cut worktree. Inline jobs never
  // create that branch, so a project's branch template cannot require a key.
  const cutsWorktree = Boolean(j.needs.readsRepo)
  if (!cutsWorktree) return seed
  if (repoRoot === null) {
    throw new Error(`${jobName} reads a repository and ${cwd} is not a git checkout`)
  }
  if (!writesJob && seed !== undefined) {
    throw new Error('--seed is only valid for writing runs; seeds belong to writing runs')
  }
  // A key is required only when a writing worktree's branch template names it,
  // and a seed belongs only to a writing worktree. Read-only jobs bypass both
  // declarations. A resumed turn works in the tree its parent already has, so
  // demanding either again blocks every ruling.
  if (reusesWorktree) return seed
  const project = projectAt(cwd)
  if (project?.settings.worktree) assertRegisterBranches(project)
  const tool = resolvedWorktreeTool(project)
  if (project) {
    const malformed = validateStoredProjectSettings(project.settings, project.path)
    if (malformed.length) throw new Error(malformed.join('\n'))
  }
  const seedDecision = projectSeedPreflight({
    requested: seed,
    writesRepo: writesJob,
    project,
    tool,
    baseRef,
  })
  const effectiveSeed = seedDecision.seed
  const keyPattern = tool?.keyPattern ?? DEFAULT_TASK_KEY_PATTERN
  const problems: string[] = []
  if (key && !new RegExp(keyPattern).test(key)) {
    problems.push(`key "${key}" does not match ${keyPattern}`)
  }
  if (writesJob && tool?.create && !tool.branch) {
    problems.push(
      `this project's worktree create command has no branch template.\n` +
        `Set the worktree branch key with:\n` +
        `  ${PLATFORM_SLUG} project set ${project!.name} --settings '{"worktree":{"branch":"<template>"}}'`,
    )
  }
  if (writesJob && tool?.branch?.includes('{key}') && !key) {
    problems.push(
      `this project's branch names must carry a ticket key (${tool.branch}), and orchestrator will ` +
        `not invent one.\n  --key <KEY-123>`,
    )
  }
  if (writesJob && seedDecision.refusal) {
    problems.push(seedDecision.refusal)
  } else if (writesJob && createHasPlaceholder(tool?.create, 'seed') && !effectiveSeed) {
    problems.push(
      `this project's worktree create arguments contain {seed}, so a seed is required.\n` +
        `  --seed <value>`,
    )
  }
  if (problems.length) throw new Error(problems.join('\n'))
  const selectedCreate = writesJob ? tool?.create : tool?.readonly_create
  if (project && selectedCreate && !createCommandExists(selectedCreate, project.path)) {
    const command =
      typeof selectedCreate === 'object' && 'command' in selectedCreate
        ? selectedCreate.command
        : 'sh'
    throw new Error(
      `project ${project.name} worktree create command ${command} is absent or not executable; install ${command} or make it executable, then retry`,
    )
  }
  if (writesJob && tool && !seedAlreadyValidated && project) {
    validateProjectSeed(project, effectiveSeed)
  }
  return effectiveSeed
}

/**
 * Chain roots, not rows: every turn of a resumed chain records the same
 * worktree (eleven rows for one tree in the live store), and the exemption
 * asks whether ONE chain owns the tree.
 */
export function recordedChainRootsForWorktree(path: string): string[] {
  const real = realpathOrSpelled(path)
  const rows =
    real === path
      ? (db()
          .query(
            'SELECT COALESCE(parent_run_record_id,record_id) AS root FROM run WHERE worktree = ?',
          )
          .all(path) as { root: string }[])
      : (db()
          .query(
            'SELECT COALESCE(parent_run_record_id,record_id) AS root FROM run WHERE worktree = ? OR worktree = ?',
          )
          .all(path, real) as { root: string }[])
  return [...new Set(rows.map((row) => row.root))]
}

/**
 * The caller-at-trunk exemption is granted from explicit resume identity only:
 * the chain being resumed, or a --base / --cwd that resolves to exactly one
 * recorded run's worktree path or branch tip. Equality is realpath or commit,
 * never a suffix, and never a table scan.
 */
export function namesRecordedRunTree(opts: {
  cwd: string
  explicitCwd?: boolean
  base?: string
  resume?: {
    parent: string
    worktree: { path: string } | null
    recordedWorktreeOwnerRunId?: string
  }
}): boolean {
  if (opts.resume) {
    const row = db()
      .query('SELECT worktree FROM run WHERE record_id = ?')
      .get(opts.resume.recordedWorktreeOwnerRunId ?? opts.resume.parent) as {
      worktree: string | null
    } | null
    const recorded = row?.worktree ?? opts.resume.worktree?.path
    if (!recorded) return false
    return realpathOrSpelled(recorded) === realpathOrSpelled(opts.cwd)
  }
  if (opts.explicitCwd) return recordedChainRootsForWorktree(opts.cwd).length === 1
  if (!opts.base) return false
  const roots = new Set(
    (
      db()
        .query('SELECT COALESCE(parent_run_record_id,record_id) AS root FROM run WHERE branch = ?')
        .all(opts.base) as { root: number }[]
    ).map((row) => row.root),
  )
  try {
    const oid = resolveBase(opts.cwd, opts.base)
    const byCommit = db()
      .query(
        'SELECT COALESCE(parent_run_record_id,record_id) AS root FROM run WHERE head_commit = ?',
      )
      .all(oid) as { root: number }[]
    for (const row of byCommit) roots.add(row.root)
  } catch {
    /* --base is not a commit here */
  }
  return roots.size === 1
}
