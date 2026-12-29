// concern: detached release checkout lifecycle

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { shellQuote } from '../../../shared/shell-quote.ts'
import { releaseChangeTreeByPath } from '../close/change-tree-release.ts'
import { closeOutRun } from '../close/close-out.ts'
import { db, nowIso, writableDb, writeTransaction } from '../database/db.ts'
import { git, gitToplevel, repoRootOf } from '../git/git-environment.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import { type Project, projectAt, resolvedWorktreeTool } from '../project/projects.ts'
import { recipeBrowserHost } from '../recipe/recipe-browser-host.ts'
import { loadRecipeAtBase } from '../recipe/recipe-loader.ts'
import { provisionTrackedRecipeInExistingTree } from '../recipe/tracked-recipe.ts'
import { buildTrackedWorktreeAddArgv } from '../recipe/tracked-worktree-add.ts'
import { recordCreatedWorktreeClaims } from '../resources/resource-claims.ts'
import { acquireRunLease } from '../run/run-lease.ts'
import { nextRunNumber } from '../run/run-number.ts'
import { TERMINAL_RUN_STATUS_SET } from '../run/run-status.ts'
import { RELEASE_TREE_JOB } from '../run/synthetic-lifecycle-job.ts'
import { readWorktreeMarker } from '../worktree/worktree-attribution.ts'
import { attributeWorktree, verifyFreshWorktree } from '../worktree/worktree-create.ts'
import { observedChangeWorktree } from '../worktree/worktree-inventory.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import type { ReleaseCheckout } from './release-at-commit.ts'

const lockReason = (id: string) => `${PLATFORM_SLUG} release ${id}`
const errorText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

function recordCheckout(id: string, project: Project, name: string, tree: Worktree) {
  const startedAt = nowIso()
  return writeTransaction(() => {
    db()
      .query(
        `INSERT INTO run
         (record_id,number,started_at,agent,job,repo,project_record_id,cwd,worktree,
          base_commit,worktree_source,prompt_sha,prompt_bytes,prompt_head,status,evidence_excluded,pid)
       VALUES (?,?,?,?,?,?,?,?,?,?,'recipe',?,?,?,'running',?,?)`,
      )
      .run(
        id,
        nextRunNumber(db()),
        startedAt,
        '(release)',
        RELEASE_TREE_JOB,
        project.name,
        project.recordId,
        project.path,
        tree.path,
        tree.base,
        createHash('sha256').update(name).digest('hex').slice(0, 16),
        Buffer.byteLength(name),
        name,
        'release checkout lifecycle row',
        process.pid,
      )
    recordCreatedWorktreeClaims(db(), {
      rootRunId: id,
      runId: id,
      projectId: project.recordId,
      owned: true,
      path: tree.path,
      head: tree.base,
      mintedBranch: null,
      label: id,
      claimedAt: startedAt,
    })
    return acquireRunLease(id)
  })
}

function terminalize(id: string, failure: string | null): void {
  db()
    .query(
      `UPDATE run SET status=?,error=?,exit_code=?,
              latency_ms=MAX(0,CAST((julianday(?)-julianday(started_at))*86400000 AS INTEGER))
        WHERE record_id=? AND status='running'`,
    )
    .run(failure === null ? 'ok' : 'failed', failure, failure === null ? 0 : 1, nowIso(), id)
}

type ReleaseCheckoutAdoption =
  | { kind: 'ready' }
  | { kind: 'held'; reason: string }
  | { kind: 'would-adopt'; path: string }

const adoptionHeld = (reason: string): ReleaseCheckoutAdoption => ({ kind: 'held', reason })

/** Complete attribution of a dead release's creation lock before ordinary close-out. */
export function adoptReleaseCheckout(id: string, dryRun: boolean): ReleaseCheckoutAdoption {
  const row = db()
    .query<
      {
        job: string
        status: string
        cwd: string
        worktree: string | null
        base_commit: string | null
      },
      [string]
    >('SELECT job,status,cwd,worktree,base_commit FROM run WHERE record_id=?')
    .get(id)
  if (!row || row.job !== RELEASE_TREE_JOB || !TERMINAL_RUN_STATUS_SET.has(row.status))
    return adoptionHeld('the release row is not terminal')
  const path = row.worktree
  if (!path || !existsSync(path)) return { kind: 'ready' }
  try {
    const adopt = (): ReleaseCheckoutAdoption => {
      const marker = readWorktreeMarker(path)
      const registration = observedChangeWorktree(
        git(['worktree', 'list', '--porcelain', '-z'], row.cwd),
        path,
      )
      if (!registration) return adoptionHeld(`Git does not register ${path} in ${row.cwd}`)
      const marked =
        marker.state === 'present' && marker.runRecordId === id && marker.repoRoot === row.cwd
      if (marked && !registration.locked) return { kind: 'ready' }
      if (marker.state !== 'absent' && !marked)
        return adoptionHeld(`worktree marker at ${path} does not name this release`)
      if (registration.lockReason !== lockReason(id))
        return adoptionHeld(
          `expected Git lock reason ${lockReason(id)}, found ${registration.lockReason ?? 'none'}`,
        )
      if (gitToplevel(path) !== realpathSync(path) || repoRootOf(path) !== realpathSync(row.cwd))
        return adoptionHeld(
          `worktree ${path} does not resolve to its registered repository and checkout root`,
        )
      const commit = git(['rev-parse', '--verify', 'HEAD'], path)
      if (registration.branch !== null || !row.base_commit || commit !== row.base_commit)
        return adoptionHeld(
          `worktree ${path} is not detached at the recorded commit ${row.base_commit}`,
        )
      if (dryRun) return { kind: 'would-adopt', path }
      if (!marked) {
        git(['restore', '--source', commit, '--staged', '--worktree', '--', ':/'], path)
        attributeWorktree(
          {
            path,
            branch: '',
            base: commit,
            repoRoot: row.cwd,
            source: 'recipe',
            mintedBranch: null,
          },
          id,
          undefined,
          false,
        )
      }
      git(['worktree', 'unlock', path], row.cwd)
      return { kind: 'ready' }
    }
    return dryRun ? adopt() : withWorktreeCreateLock(row.cwd, adopt)
  } catch (cause) {
    return adoptionHeld(errorText(cause))
  }
}

async function removeCheckout(
  id: string,
  setupFailed = false,
): ReturnType<ReleaseCheckout['finish']> {
  const adoption = adoptReleaseCheckout(id, false)
  if (adoption.kind === 'held') return { outcome: 'kept', reason: adoption.reason }
  const result = await closeOutRun(id, {
    intent: setupFailed ? 'failed-provision' : 'operator-removal',
    releaseChangeTree: releaseChangeTreeByPath,
  })
  if (result.outcome === 'released' || result.outcome === 'absent')
    return { outcome: result.outcome }
  if (result.outcome === 'held' || result.outcome === 'live')
    return { outcome: 'kept', reason: result.detail }
  return { outcome: 'failed', detail: result.detail }
}

export async function createReleaseCheckout(
  projectPath: string,
  label: string,
  commit: string,
): Promise<ReleaseCheckout> {
  const project = projectAt(projectPath)
  const tool = resolvedWorktreeTool(project)
  if (!project || !tool?.recipePath)
    throw new Error(
      `checkout ${projectPath} needs a registered tracked recipe for release. Run ` +
        (project
          ? `\`${PLATFORM_SLUG} project set ${shellQuote(project.name)} --settings '{"worktree":{"create":null,"recipe":null,"recipePath":"<tracked-recipe-path>"}}'\``
          : `\`${PLATFORM_SLUG} project add ${shellQuote(projectPath)} --settings '{"worktree":{"recipePath":"<tracked-recipe-path>"}}'\``) +
        ' with the path to the tracked recipe, then retry',
    )
  const recipe = loadRecipeAtBase({
    repoRoot: project.path,
    recipePath: tool.recipePath,
    recipeInferred: tool.recipeInferred,
    baseRef: commit,
    projectName: project.name,
  }).recipe
  writableDb()
  const id = newRecordId()
  const name = `orch-${id}`
  const tree: Worktree = {
    path: join(project.path, '.claude', 'worktrees', name),
    branch: '',
    base: commit,
    repoRoot: project.path,
    source: 'recipe',
    mintedBranch: null,
  }
  const lease = recordCheckout(id, project, label, tree)
  try {
    withWorktreeCreateLock(project.path, () => {
      mkdirSync(dirname(tree.path), { recursive: true })
      git(
        buildTrackedWorktreeAddArgv({
          ...tree,
          detached: true,
          existingBranch: false,
          lockReason: lockReason(id),
          relativePaths: recipe.relativePaths === true,
        }),
        project.path,
      )
      attributeWorktree(tree, id, undefined, false)
      git(['worktree', 'unlock', tree.path], project.path)
    })
    provisionTrackedRecipeInExistingTree({
      ...tree,
      tool,
      runId: id,
      name,
      baseRef: commit,
      detached: true,
      projectName: project.name,
      browserHost: recipeBrowserHost(),
      attribute: () => {},
      verify: verifyFreshWorktree,
      remove: () => {
        throw new Error('release setup is removed through close-out')
      },
      removeProvisioned: () => {
        throw new Error('release setup is removed through close-out')
      },
    })
  } catch (cause) {
    try {
      terminalize(id, errorText(cause))
    } finally {
      lease.release()
    }
    let residue: string | undefined
    try {
      const cleanup = await removeCheckout(id, true)
      if (cleanup.outcome === 'kept') residue = cleanup.reason
      if (cleanup.outcome === 'failed') residue = cleanup.detail
    } catch (cleanupError) {
      residue = errorText(cleanupError)
    }
    if (residue) throw new Error(`${errorText(cause)}; release checkout residue: ${residue}`)
    throw cause
  }
  return {
    path: tree.path,
    finish(failure) {
      try {
        terminalize(id, failure)
      } finally {
        lease.release()
      }
      return removeCheckout(id)
    },
  }
}
