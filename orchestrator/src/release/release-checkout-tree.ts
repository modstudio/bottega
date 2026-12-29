// concern: detached release checkout lifecycle

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { shellQuote } from '../../../shared/shell-quote.ts'
import { releaseChangeTreeByPath } from '../close/change-tree-release.ts'
import { db, nowIso, writableDb, writeTransaction } from '../database/db.ts'
import { type Project, projectAt, resolvedWorktreeTool } from '../project/projects.ts'
import { recipeBrowserHost } from '../recipe/recipe-browser-host.ts'
import { loadRecipeAtBase } from '../recipe/recipe-loader.ts'
import { provisionTrackedRecipeInExistingTree } from '../recipe/tracked-recipe.ts'
import { recordCreatedWorktreeClaims } from '../resources/resource-claims.ts'
import { acquireRunLease } from '../run/run-lease.ts'
import { nextRunNumber } from '../run/run-number.ts'
import { RELEASE_TREE_JOB } from '../run/synthetic-lifecycle-job.ts'
import {
  adoptSystemCheckout,
  createSystemCheckout,
  removeSystemCheckout,
} from '../system-checkout/system-checkout.ts'
import { verifyFreshWorktree } from '../worktree/worktree-create.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import type { ReleaseCheckout } from './release-at-commit.ts'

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

export function adoptReleaseCheckout(id: string, dryRun: boolean) {
  return adoptSystemCheckout(id, RELEASE_TREE_JOB, dryRun, 'release')
}

async function removeCheckout(
  id: string,
  setupFailed = false,
): ReturnType<ReleaseCheckout['finish']> {
  const adoption = adoptReleaseCheckout(id, false)
  if (adoption.kind === 'held') return { outcome: 'kept', reason: adoption.reason }
  const result = await removeSystemCheckout(id, {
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
    createSystemCheckout(tree, id, 'release', recipe.relativePaths)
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
