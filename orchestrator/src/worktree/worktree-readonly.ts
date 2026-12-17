// concern: worktree-readonly
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { assertBranchRefMayBeCreated, observeBranchRef } from '../branch/branch-ref-guard.ts'
import {
  borrowedCheckoutOf,
  git,
  gitInput,
  gitOk,
  repoRootOf,
  targetGitEnvironment,
} from '../git/git-environment.ts'
import { projectAt, type WorktreeTool } from '../project/projects.ts'
import {
  measureProvisioningPhase,
  provisionMeasurementRecorder,
} from './provisioning-measurement.ts'
import {
  attributeWorktree,
  type RecordWorktree,
  runCreateTool,
  verifyFreshWorktree,
} from './worktree-create.ts'
import { provisionWorktree, type WorktreeProvision } from './worktree-provision.ts'
import { removeReadOnlyDirectory, removeReadOnlyTree } from './worktree-remove.ts'
import { assertCreateVarsAvailable } from './worktree-template.ts'
import type { Worktree } from './worktree-types.ts'

/** The read-only checkout orchestrator chooses under a project's worktrees root. */
export function readOnlyWorktreePath(repoRoot: string, runId: string): string {
  return join(repoRoot, '.claude', 'worktrees', `orch-${runId}`)
}

/** One deterministic checkout for every confined lens reviewing this commit. */
export function sharedReviewWorktreePath(repoRoot: string, commit: string): string {
  return join(repoRoot, '.claude', 'worktrees', `orch-review-${commit.slice(0, 12)}`)
}

export function createReadOnlyWorktree(
  cwd: string,
  runId: string,
  base: string,
  record?: RecordWorktree,
  provision: WorktreeProvision = [],
  provisionTimeoutMs?: number,
  recordPending?: RecordWorktree,
): Worktree {
  const repoRoot = repoRootOf(cwd)
  if (!repoRoot) throw new Error(`not a git repository: ${cwd}`)
  const path = readOnlyWorktreePath(repoRoot, runId)
  return createReadOnlyWorktreeAt(
    repoRoot,
    path,
    runId,
    base,
    record,
    provision,
    provisionTimeoutMs,
    false,
    recordPending,
  )
}

function createReadOnlyWorktreeAt(
  repoRoot: string,
  path: string,
  runId: string,
  base: string,
  record?: RecordWorktree,
  provision: WorktreeProvision = [],
  provisionTimeoutMs?: number,
  sharedReader = false,
  recordPending?: RecordWorktree,
): Worktree {
  mkdirSync(dirname(path), { recursive: true })
  if (existsSync(path))
    throw new Error(`worktree ${path} already exists; run ${runId} would overwrite it`)
  const worktree = { path, branch: '', base, repoRoot, source: 'clone' as const, sharedReader }
  recordPending?.(worktree)
  try {
    const landingBranch = projectAt(repoRoot)?.settings.trunk?.trim() || null
    const remoteTrackingRefs = landingRemoteTrackingRefs(
      snapshotRemoteTrackingRefs(repoRoot),
      landingBranch,
    )
    git(['clone', '--shared', '--no-checkout', repoRoot, path], repoRoot)
    git(['checkout', '--detach', base], path)
    git(['remote', 'remove', 'origin'], path)
    restoreRemoteTrackingRefs(path, remoteTrackingRefs)
    measureProvisioningPhase(runId, 'dependency', 'declared dependencies', () =>
      provisionWorktree(
        repoRoot,
        path,
        provision,
        'the project register row',
        provisionTimeoutMs,
        provisionMeasurementRecorder(runId),
      ),
    )
    attributeWorktree(worktree, runId, record)
    measureProvisioningPhase(runId, 'verify', 'read-only checkout', () => {
      verifyFreshWorktree(worktree)
      verifyBorrowedCheckout(path, repoRoot)
    })
    return worktree
  } catch (error) {
    const cleanup = removeReadOnlyDirectory(worktree)
    if (cleanup.removed) throw error
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\ncleanup: ${cleanup.detail}`,
    )
  }
}

export type SharedReaderResolution = {
  worktree: Worktree
  fallbackReason: string | null
}

/** Create, attach to, or conservatively decline the shared review checkout. */
export function resolveSharedReadOnlyWorktree(input: {
  cwd: string
  runId: string
  commit: string
  record?: RecordWorktree
  recordPending?: RecordWorktree
  provision?: WorktreeProvision
  provisionTimeoutMs?: number
}): SharedReaderResolution {
  const repoRoot = repoRootOf(input.cwd)
  if (!repoRoot) throw new Error(`not a git repository: ${input.cwd}`)
  const path = sharedReviewWorktreePath(repoRoot, input.commit)
  if (!existsSync(path)) {
    return {
      worktree: createReadOnlyWorktreeAt(
        repoRoot,
        path,
        input.runId,
        input.commit,
        input.record,
        input.provision,
        input.provisionTimeoutMs,
        true,
        input.recordPending,
      ),
      fallbackReason: null,
    }
  }
  const candidate = {
    path,
    branch: '',
    base: input.commit,
    repoRoot,
    source: 'clone' as const,
  }
  try {
    verifyFreshWorktree(candidate)
    verifyBorrowedCheckout(path, repoRoot)
  } catch (error) {
    return {
      worktree: {
        ...createReadOnlyWorktree(
          repoRoot,
          input.runId,
          input.commit,
          input.record,
          input.provision,
          input.provisionTimeoutMs,
          input.recordPending,
        ),
        sharedReader: false,
      },
      fallbackReason: String((error as Error).message ?? error),
    }
  }
  const attached = { ...candidate, sharedReader: true }
  input.recordPending?.(attached)
  input.record?.(attached)
  return { worktree: attached, fallbackReason: null }
}

export type RemoteTrackingRef = { ref: string; object: string }

/** Select only each remote's copy of the registered landing branch. */
export function landingRemoteTrackingRefs(
  refs: RemoteTrackingRef[],
  landingBranch: string | null,
): RemoteTrackingRef[] {
  if (!landingBranch) return []
  const prefix = 'refs/remotes/'
  return refs.filter(({ ref }) => {
    if (!ref.startsWith(prefix)) return false
    const remoteAndBranch = ref.slice(prefix.length)
    const separator = remoteAndBranch.indexOf('/')
    return separator > 0 && remoteAndBranch.slice(separator + 1) === landingBranch
  })
}

/** Parse readable ref candidates, ignoring output that cannot identify both fields. */
export function parseRemoteTrackingRefs(output: string): RemoteTrackingRef[] {
  const refs: RemoteTrackingRef[] = []
  for (const line of output.split('\n')) {
    const fields = line.split('\t')
    if (fields.length !== 2) continue
    const [ref, object] = fields
    if (!ref || !object) continue
    refs.push({ ref, object })
  }
  return refs
}

/** Read private candidates before the clone's transport configuration is removed. */
function snapshotRemoteTrackingRefs(repoRoot: string): RemoteTrackingRef[] {
  try {
    return parseRemoteTrackingRefs(
      git(['for-each-ref', '--format=%(refname)%09%(objectname)', 'refs/remotes/'], repoRoot),
    )
  } catch {
    return []
  }
}

function restoreRemoteTrackingRefs(path: string, refs: RemoteTrackingRef[]): void {
  for (const ref of refs) {
    try {
      // branch-ref-guard: non-local refs/remotes/
      gitInput(
        ['update-ref', '--stdin'],
        path,
        new TextEncoder().encode(`update ${ref.ref} ${ref.object}\n`),
      )
    } catch {
      // A borrowed revision name is optional; the reader clone remains usable without it.
    }
  }
}

/** Let a project provision a detached read-only checkout at orchestrator's chosen path. */
export function createReadOnlyWithTool(
  tool: WorktreeTool,
  cwd: string,
  runId: string,
  base: string,
  record?: RecordWorktree,
  recordPending?: RecordWorktree,
): Worktree {
  const repoRoot = repoRootOf(cwd)
  if (!repoRoot) throw new Error(`not a git repository: ${cwd}`)
  if (!tool.readonly_create) throw new Error('project declares no readonly_create command')
  const path = readOnlyWorktreePath(repoRoot, runId)
  if (existsSync(path))
    throw new Error(`worktree ${path} already exists; run ${runId} would overwrite it`)
  const vars = { path, base }
  recordPending?.({
    path,
    branch: '',
    base,
    repoRoot,
    source: 'readonly_recipe',
    mintedBranch: null,
  })
  assertCreateVarsAvailable(tool.readonly_create, vars)
  const branchesBefore = localBranchTips(repoRoot)
  const result = runCreateTool(tool.readonly_create, vars, repoRoot, targetGitEnvironment(cwd))
  let branch = ''
  try {
    if (!result.ok)
      throw new Error(`the project's read-only worktree tool failed:\n${result.out.slice(-1500)}`)
    if (!existsSync(path)) {
      throw new Error(
        `the project's read-only worktree tool reported success but ${path} does not exist`,
      )
    }
    branch = gitOk(['symbolic-ref', '--quiet', '--short', 'HEAD'], path) ?? ''
    if (branch)
      throw new Error(`the project's read-only worktree tool created attached branch ${branch}`)
    const worktree = {
      path,
      branch: '',
      base,
      repoRoot,
      source: 'readonly_recipe' as const,
      mintedBranch: null,
    }
    attributeWorktree(worktree, runId, record)
    verifyFreshWorktree(worktree)
    verifyBorrowedCheckout(path, repoRoot)
    return worktree
  } catch (error) {
    if (!existsSync(path)) throw error
    const previousTip = branch ? branchesBefore.get(branch) : undefined
    const cleanup = removeReadOnlyTree(
      tool,
      {
        path,
        branch,
        base,
        repoRoot,
        source: 'readonly_recipe',
      },
      previousTip !== undefined,
    )
    if (cleanup.removed && branch && previousTip !== undefined) {
      const restored = restoreBranchToTip(repoRoot, branch, previousTip)
      if (!restored.ok) {
        cleanup.removed = false
        cleanup.detail =
          `${cleanup.detail}; could not restore pre-existing branch ${branch} ` +
          `to ${previousTip}: ${restored.error}`
      }
    }
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n` +
        `cleanup: ${cleanup.removed ? 'removed' : cleanup.detail}`,
    )
  }
}

/** Enforce the generic readonly_create contract after either creation path. */
function verifyBorrowedCheckout(path: string, repoRoot: string): void {
  const source = borrowedCheckoutOf(path)
  if (!source || source !== repoRoot) {
    throw new Error(
      `read-only checkout ${path} does not borrow objects from main checkout ${repoRoot}`,
    )
  }
}

function localBranchTips(repoRoot: string): Map<string, string> {
  const lines = git(
    ['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/'],
    repoRoot,
  )
  return new Map(
    lines
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const split = line.lastIndexOf(' ')
        return [line.slice(0, split), line.slice(split + 1)]
      }),
  )
}

function restoreBranchToTip(
  repoRoot: string,
  branch: string,
  tip: string,
): { ok: true } | { ok: false; error: string } {
  const current = observeBranchRef(repoRoot, branch).exactTip
  if (current === tip) return { ok: true }
  if (current === null) assertBranchRefMayBeCreated(repoRoot, branch)
  const expected = current ?? '0000000000000000000000000000000000000000'
  // branch-ref-guard: assertBranchRefMayBeCreated
  const p = Bun.spawnSync(['git', 'update-ref', `refs/heads/${branch}`, tip, expected], {
    cwd: repoRoot,
    env: targetGitEnvironment(repoRoot),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return p.exitCode === 0
    ? { ok: true }
    : { ok: false, error: p.stderr.toString().trim() || `exit ${p.exitCode}` }
}

/** Refuse a newly created tree whose files or index do not exactly describe HEAD. */
