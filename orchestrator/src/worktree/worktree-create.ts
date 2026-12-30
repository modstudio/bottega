// concern: worktree-create
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { assertBranchRefMayBeCreated } from '../branch/branch-ref-guard.ts'
import { settleCreateTimeBranchCleanup } from '../branch/create-time-settlement.ts'
import { db } from '../database/db.ts'
import { git } from '../git/git-environment.ts'
import { addGitInfoExcludes } from '../git/git-info-exclude.ts'
import type { ChangeTreeIdentity } from '../lifecycle/tree-identity.ts'
import type { WorktreeTool } from '../project/projects.ts'
import { dbNameFor, type Recipe, type RecipeDatabaseProvider, runRecipe } from '../recipe/recipe.ts'
import { buildTrackedWorktreeAddArgv } from '../recipe/tracked-worktree-add.ts'
import { ORCH_RUN_MARKER } from './worktree-attribution.ts'
import { branchTip, removeFor, removeWorktree } from './worktree-remove.ts'
import { createArgv, fillArg, type WorktreeCreate } from './worktree-template.ts'
import type { Worktree } from './worktree-types.ts'

export type RecordWorktree = (worktree: Worktree) => void
export type RecordRecipeResource = (resource: {
  kind: 'database'
  provider: RecipeDatabaseProvider
  name: string
}) => void
export type ClaimRecipePort = (input?: {
  block?: {
    label: string
    probe(port: number): boolean
    contention(start: number, reason: string): void
  }
}) => number
export const changeRecipeDatabaseName = (repoRoot: string, changeId: string): string =>
  dbNameFor(repoRoot.split('/').pop() ?? 'app', changeId)

/** Run only the git call for a change-owned tree. The caller owns the repository create lock. */
export function addChangeWorktreeUnlocked(input: {
  repoRoot: string
  identity: ChangeTreeIdentity
  base: string
  existingBranch: boolean
  relativePaths?: boolean
}): Worktree {
  mkdirSync(dirname(input.identity.path), { recursive: true })
  if (!input.existingBranch) assertBranchRefMayBeCreated(input.repoRoot, input.identity.branch)
  git(
    buildTrackedWorktreeAddArgv({
      branch: input.identity.branch,
      path: input.identity.path,
      base: input.base,
      detached: false,
      existingBranch: input.existingBranch,
      relativePaths: input.relativePaths,
      lockReason: input.identity.lockReason,
    }),
    input.repoRoot,
  )
  return {
    path: input.identity.path,
    branch: input.identity.branch,
    base: input.base,
    repoRoot: input.repoRoot,
    source: 'recipe',
    mintedBranch: input.existingBranch ? null : input.identity.branch,
  }
}

/** Update a crash-adopted tree to the lease holder's current epoch. The caller owns the create lock. */
export function relockChangeWorktreeUnlocked(input: {
  repoRoot: string
  identity: ChangeTreeIdentity
}): void {
  git(['worktree', 'unlock', input.identity.path], input.repoRoot)
  git(
    ['worktree', 'lock', '--reason', input.identity.lockReason, input.identity.path],
    input.repoRoot,
  )
}

/** Attribute and provision a change-owned inline-recipe tree after the create lock is released. */
export function provisionChangeWorktree(input: {
  worktree: Worktree
  tool: WorktreeTool
  runId: string
  changeId: string
  record?: RecordWorktree
  recordRecipeResource?: RecordRecipeResource
  claimRecipePort?: ClaimRecipePort
}): Worktree {
  if (input.tool.create)
    throw new Error(
      'change-owned command-template creation is not implemented; use a tracked recipe until lifecycle slice 6 lands',
    )
  attributeWorktree(input.worktree, input.runId, input.record, false)
  const steps = runRecordedRecipe(
    input.worktree,
    input.tool.recipe ?? {},
    input.runId,
    input.recordRecipeResource,
    input.claimRecipePort,
    input.changeId,
  )
  const failed = steps.find((step) => !step.ok)
  if (failed)
    throw new Error(`worktree setup failed at "${failed.step}":\n${failed.detail.slice(-1200)}`)
  verifyFreshWorktree(input.worktree)
  return input.worktree
}

function runRecordedRecipe(
  worktree: Worktree,
  recipe: Recipe,
  runId: string,
  recordRecipeResource: RecordRecipeResource | undefined,
  claimRecipePort: ClaimRecipePort | undefined,
  resourceIdentity: string,
): ReturnType<typeof runRecipe> {
  const dbName = changeRecipeDatabaseName(worktree.repoRoot, resourceIdentity)
  let recipeStarted = false
  try {
    const servePort = recipe.serve
      ? (
          claimRecipePort ??
          (() => {
            throw new Error('recipe serve requires a claimed port')
          })
        )()
      : null
    recipeStarted = true
    return runRecipe(recipe, worktree.path, dbName, String(servePort ?? ''), (provider, name) =>
      recordRecipeResource?.({ kind: 'database', provider, name }),
    )
  } catch (error) {
    const cleanup = recipeStarted
      ? removeFor(
          worktree,
          worktree.repoRoot,
          false,
          false,
          runId,
          false,
          false,
          false,
          resourceIdentity,
        )
      : removeWorktree(worktree, false, branchTip(worktree.repoRoot, worktree.branch))
    settleCreateTimeBranchCleanup(worktree, runId)
    throw new Error(
      `${String((error as Error)?.message ?? error)}\n` +
        `unrecorded recipe resource cleanup: ${cleanup.removed ? 'removed' : cleanup.detail}`,
    )
  }
}

/** Mark a tree as orch-owned without asking the project to track orchestrator metadata. */
function markWorktree(
  path: string,
  runId: string,
  repoRoot: string,
  source: NonNullable<Worktree['source']>,
): void {
  const owner = db()
    .query<{ record_id: string }, [string]>('SELECT record_id FROM run WHERE record_id=?')
    .get(runId)
  if (!owner) throw new Error(`cannot mark worktree: no run ${runId}`)
  writeFileSync(join(path, ORCH_RUN_MARKER), `${owner.record_id}\n${repoRoot}\nsource: ${source}\n`)
  addGitInfoExcludes(path, [ORCH_RUN_MARKER])
}

/**
 * Give a newly-created directory an owner before any later setup can fail.
 *
 * The database pointer deliberately comes before the marker. If recording
 * succeeds and marking fails, the run still names the directory and explicit
 * cleanup can reclaim it. The reverse order recreates the orphan this boundary
 * exists to prevent. A failed record tears the new tree down immediately.
 */
export function attributeWorktree(
  worktree: Worktree,
  runId: string,
  record?: RecordWorktree,
  removeOnFailure = true,
): void {
  try {
    record?.(worktree)
  } catch (e) {
    if (!removeOnFailure) throw e
    const cleanup = removeFor(worktree, worktree.repoRoot, false, false, runId)
    throw new Error(
      `${String((e as Error)?.message ?? e)}\n` +
        `unrecorded worktree cleanup: ${cleanup.removed ? 'removed' : cleanup.detail}`,
    )
  }
  const recorded = db().query('SELECT status FROM run WHERE record_id=?').get(runId) as {
    status: string
  } | null
  if (recorded?.status === 'stopped') {
    if (!removeOnFailure) throw new Error(`run ${runId} stopped during worktree creation`)
    const cleanup = removeFor(worktree, worktree.repoRoot, false, false, runId)
    settleCreateTimeBranchCleanup(worktree, runId)
    if (cleanup.removed) {
      db().query('UPDATE run SET worktree=NULL WHERE record_id=?').run(runId)
    }
    throw new Error(
      `run ${runId} stopped during worktree creation; ` +
        `cleanup: ${cleanup.removed ? 'removed' : cleanup.detail}`,
    )
  }
  if (!worktree.source) throw new Error(`worktree ${worktree.path} has no lifecycle source`)
  markWorktree(worktree.path, runId, worktree.repoRoot, worktree.source)
}

/**
 * Fill and run a trusted shell declaration. Create reaches this only through
 * the registration-validated pipeline escape hatch; remove and sweep remain
 * lifecycle shell templates are outside the create-command pipeline.
 */

export function runCreateTool(
  create: WorktreeCreate | string,
  vars: Record<string, string>,
  cwd: string,
  env: NodeJS.ProcessEnv,
): { ok: boolean; out: string } {
  const argv = createArgv(create, vars)
  const declaredEnv =
    typeof create === 'object' && 'command' in create
      ? Object.fromEntries(
          Object.entries(create.env ?? {}).map(([name, value]) => [name, fillArg(value, vars)]),
        )
      : {}
  const p = Bun.spawnSync(argv, {
    cwd,
    env: { ...env, ...declaredEnv },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const out = `${p.stdout.toString()}${p.stderr.toString()}`.trim()
  return { ok: p.exitCode === 0, out }
}

export function verifyFreshWorktree(worktree: Worktree): void {
  const head = git(['rev-parse', 'HEAD'], worktree.path)
  if (head !== worktree.base) {
    throw new Error(
      `worktree verification failed: ${worktree.path} claims HEAD ${head}, ` +
        `but was created for ${worktree.base}`,
    )
  }

  // `status` compares HEAD, index and disk together and names non-ignored
  // untracked paths. A corrupt index is a hard git failure here, not an empty
  // answer, so the "unable to read <oid>" incident is made loud as well.
  let status: string
  try {
    status = git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], worktree.path)
  } catch (e) {
    throw new Error(
      `worktree verification failed: could not compare ${worktree.path} with HEAD ${head}: ` +
        String((e as Error)?.message ?? e),
    )
  }
  if (status) {
    const detail = status.split('\0').filter(Boolean).join('\n').slice(0, 1500)
    throw new Error(
      `worktree verification failed: ${worktree.path} does not agree with HEAD ${head}:\n${detail}`,
    )
  }
}
