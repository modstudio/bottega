// concern: prepared dependency reclamation adapter
/** Gathers register and run facts, then reclaims only rebuildable prepare cache keys. */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { prepareCacheDirectory } from '../../../shared/state-directory.ts'
import { db } from '../database/db.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import { type Project, projects } from '../project/project-read.ts'
import { resolvedWorktreeTool } from '../project/projects.ts'
import { prepareKey, reclaimPrepareCache } from '../recipe/prepare-cache.ts'
import { loadTrackedRecipe } from '../recipe/recipe-loader.ts'

export type PrepareCacheReclamationReport = {
  changeId: string
  changeKey: string
  kind: string
  reason: string
}

type LivePrepareSnapshotRow = {
  project_name: string
  recipe_snapshot: string
  resource_teardown: string | null
}

export function livePrepareKeysFromRows(rows: readonly LivePrepareSnapshotRow[]): {
  keys: Map<string, Set<string>>
  error: string | null
} {
  const keys = new Map<string, Set<string>>()
  for (const row of rows) {
    if (row.resource_teardown === 'done') continue
    try {
      const key = (JSON.parse(row.recipe_snapshot) as { prepareKey?: unknown }).prepareKey
      if (typeof key !== 'string') continue
      const projectKeys = keys.get(row.project_name) ?? new Set<string>()
      projectKeys.add(key)
      keys.set(row.project_name, projectKeys)
    } catch (cause) {
      return {
        keys,
        error: `live recipe snapshot for ${row.project_name} is malformed: ${cause instanceof Error ? cause.message : String(cause)}`,
      }
    }
  }
  return { keys, error: null }
}

function livePrepareKeys(): ReturnType<typeof livePrepareKeysFromRows> {
  const rows = db()
    .query(
      `SELECT p.name project_name,r.recipe_snapshot,r.resource_teardown
       FROM run r JOIN project p ON p.record_id=r.project_record_id
       WHERE r.recipe_snapshot IS NOT NULL`,
    )
    .all() as LivePrepareSnapshotRow[]
  return livePrepareKeysFromRows(rows)
}

function reclaimProjectPrepareCache(input: {
  project: Project
  liveKeys: ReadonlySet<string>
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  arch: string
}): PrepareCacheReclamationReport | null {
  const { project } = input
  const tool = resolvedWorktreeTool(project)
  if (!tool?.recipePath) return null
  const loaded = loadTrackedRecipe(project.path, tool.recipePath)
  if (!loaded.ok) throw new Error(loaded.errors.join('; '))
  const cached = (loaded.recipe?.provision ?? []).filter(
    (entry) => entry.prepareCache === 'php-docker',
  )
  if (!cached.length) return null
  const lockfiles = [...new Set(cached.map((entry) => entry.lockfile!))].sort()
  const currentKey = prepareKey(
    lockfiles.map((path) => ({ path, contents: readFileSync(resolve(project.path, path)) })),
    input.platform,
    input.arch,
  )
  const result = withWorktreeCreateLock(project.path, () =>
    reclaimPrepareCache({
      directory: prepareCacheDirectory(input.env, project.name),
      currentKey,
      liveKeys: input.liveKeys,
    }),
  )
  return {
    changeId: `prepare-${project.recordId}`,
    changeKey: project.name,
    kind: 'prepare-reclaim',
    reason: `removed ${result.removed.length ? result.removed.join(', ') : 'nothing'} in ${result.durationMs.toFixed(1)}ms`,
  }
}

/** Run prepare-cache reclamation for every registered project in one reconciler pass. */
export function prepareCacheReclamationReports(input: {
  projects: Project[]
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  arch: string
}): PrepareCacheReclamationReport[] {
  const live = livePrepareKeys()
  const reports: PrepareCacheReclamationReport[] = []
  for (const project of input.projects) {
    try {
      if (live.error) throw new Error(live.error)
      const report = reclaimProjectPrepareCache({
        ...input,
        project,
        liveKeys: live.keys.get(project.name) ?? new Set(),
      })
      if (report) reports.push(report)
    } catch (cause) {
      reports.push({
        changeId: `prepare-${project.recordId}`,
        changeKey: project.name,
        kind: 'unknown',
        reason: `prepare cache was not reclaimed: ${cause instanceof Error ? cause.message : String(cause)}`,
      })
    }
  }
  return reports
}

/** Gather machine facts for the reconciler's ordinary prepare-cache pass. */
export function reconcilePrepareCaches(): PrepareCacheReclamationReport[] {
  return prepareCacheReclamationReports({
    projects: [...projects(), ...projects({ retired: true })],
    env: process.env,
    platform: process.platform,
    arch: process.arch,
  })
}
