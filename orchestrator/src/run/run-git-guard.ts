// concern: run git guard
import { statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { db, nowIso } from '../database/db.ts'
import { worktreeGitDir } from '../git/git-environment.ts'
import {
  assertSharedRefGuardOutsideWritableRoots,
  ensureWorkerBranchNamespaceDirs,
  markedWorktreeRunId,
  prepareSharedRefGuard,
  sharedRefGuardPath,
  workerSharedGitRoots,
} from '../resources/ref-guard.ts'
import { resolveRefGuardHook } from '../resources/ref-guard-runtime.ts'
import { recordResourceStep } from '../resources/resource-step-recorder.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import { runRootRecord } from './run-root-record.ts'

/** Shared git roots for a writing worktree, creating the branch namespace dirs if missing. */
export function provisionWriterSharedGitRoots(
  worktree: Worktree | null,
  writesRepo: boolean,
): string[] {
  if (!worktree || !writesRepo) return []
  ensureWorkerBranchNamespaceDirs(worktree.path, worktree.branch)
  const roots = [
    worktreeGitDir(worktree.path),
    ...workerSharedGitRoots(worktree.path, worktree.branch),
  ]
  const agentsPath = join(worktree.path, '.agents')
  if (statSync(agentsPath, { throwIfNoEntry: false })?.isDirectory()) roots.push(agentsPath)
  return roots
}

/** Give writers their shared-ref guard and readers an unconditional push refusal. */
export function workerGitConfigEnvironment(
  worktree: Worktree | null,
  writesJob: boolean,
  jobName: string | undefined,
  runId?: string,
): ReturnType<typeof prepareSharedRefGuard> | undefined {
  if (!worktree) return undefined
  if (writesJob)
    return prepareSharedRefGuard(
      worktree.path,
      jobName !== 'land' ? `refs/heads/${worktree.branch}` : undefined,
      undefined,
      runId,
    )
  const markedRunId = markedWorktreeRunId(worktree.path)
  if (!markedRunId) return prepareSharedRefGuard(worktree.path, undefined, worktree.repoRoot)
  const database = db()
  const run = runRootRecord(markedRunId, database)
  if (!run) return prepareSharedRefGuard(worktree.path, undefined, worktree.repoRoot)
  const path = sharedRefGuardPath(worktree.path, worktree.repoRoot)
  return recordResourceStep(
    database,
    {
      rootRunId: run.rootRunId,
      runId: markedRunId,
      projectId: run.projectId,
      kind: 'ref_guard',
      allocationKey: path,
      identity: worktree.path,
      label: markedRunId,
      claimedAt: nowIso(),
    },
    () => prepareSharedRefGuard(worktree.path, undefined, worktree.repoRoot),
  )
}

export const writerGitConfig = workerGitConfigEnvironment

/** Refuse a worker that could replace either the published hooks or their guard executable. */
function assertWorkerGitGuardOutsideWritableRoots(
  environment: NonNullable<ReturnType<typeof workerGitConfigEnvironment>>,
  writableRoots: string[],
): void {
  assertSharedRefGuardOutsideWritableRoots(
    environment.GIT_CONFIG_VALUE_0,
    resolveRefGuardHook(),
    writableRoots,
  )
}

export function assertConfiguredGitGuard(
  environment: ReturnType<typeof workerGitConfigEnvironment>,
  writableRoots: string[],
): void {
  if (environment) assertWorkerGitGuardOutsideWritableRoots(environment, writableRoots)
}

export const HARNESS_RUN_MARKER = `${PLATFORM_SLUG}-harness-run`

/** Mark one harness run's worktree metadata for the tracked pre-push hook. */
export function installHarnessPushGuard(worktree: Worktree | null, recordId: string): void {
  if (!worktree) return
  writeFileSync(join(worktreeGitDir(worktree.path), HARNESS_RUN_MARKER), `${recordId}\n`)
}
