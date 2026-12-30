// concern: checkout creation for writing canon evaluations

import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { assertBranchRefMayBeCreated } from '../branch/branch-ref-guard.ts'
import { git } from '../git/git-environment.ts'
import { sampleHostLoad } from '../host-load-sample.ts'
import { recordedWriterProvisions } from '../recipe/recipe-snapshot.ts'
import { buildTrackedWorktreeAddArgv } from '../recipe/tracked-worktree-add.ts'
import { recordProvisioning } from './provisioning-measurement.ts'
import { resolveNewTreeBase } from './trunk-base-choice.ts'
import { resolveBase } from './worktree-caller.ts'
import { attributeWorktree, type RecordWorktree, verifyFreshWorktree } from './worktree-create.ts'
import type { Worktree } from './worktree-types.ts'

/** Create the linked checkout in an evaluation scratch repository under its create lock. */
export function createEvaluationWorktree(input: {
  admission: { kind: string }
  repoRoot: string
  cwd: string
  runId: string
  baseRef?: string
  carry: boolean
  record: RecordWorktree
}): Worktree {
  if (input.admission.kind !== 'evaluation') {
    throw new Error(
      `cannot create an evaluation checkout without evaluation admission; use ${PLATFORM_SLUG} run start implement --key <KEY> to create a worktree through a change`,
    )
  }

  const started = performance.now()
  const hostLoad = sampleHostLoad()
  const { repoRoot, runId } = input
  let worktree: Worktree | undefined
  let outcome: 'ok' | 'failed' = 'failed'
  try {
    const base = input.baseRef
      ? resolveBase(repoRoot, input.baseRef)
      : resolveNewTreeBase({ cwd: input.cwd, ref: null, carry: input.carry })
    const directory = join(repoRoot, '.claude', 'worktrees')
    const branch = `orch/${runId}`
    const path = join(directory, `orch-${runId}`)
    mkdirSync(directory, { recursive: true })
    if (existsSync(path)) {
      throw new Error(`worktree ${path} already exists; run ${runId} would overwrite it`)
    }
    assertBranchRefMayBeCreated(repoRoot, branch)
    // branch-ref-guard: assertBranchRefMayBeCreated
    git(
      buildTrackedWorktreeAddArgv({ branch, path, base, detached: false, existingBranch: false }),
      repoRoot,
    )
    const created: Worktree = { path, branch, base, repoRoot, source: 'git', mintedBranch: branch }
    attributeWorktree(created, runId, input.record)
    verifyFreshWorktree(created)
    worktree = created
    outcome = 'ok'
    return worktree
  } finally {
    recordProvisioning({
      runId,
      kind: 'writer',
      outcome,
      started,
      hostLoad,
      tree: worktree?.path,
      provisions: recordedWriterProvisions(runId),
    })
  }
}
