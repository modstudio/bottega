// concern: lifecycle reconciler child resource inventory
/** Compares machine child resources with their hosted tree rows. */

import { existsSync } from 'node:fs'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { db } from '../database/db.ts'
import { projectsIncludingRetired } from '../project/project-read.ts'
import { resolvedWorktreeTool } from '../project/projects.ts'
import { listChangeTreeDatabases } from '../recipe/database-provision.ts'
import { loadTrackedRecipe } from '../recipe/recipe-loader.ts'
import { DOCKER_EXECUTABLE } from '../resources/docker-executable.ts'
import { recipePortBlockLeases } from '../resources/resource-claims.ts'
import { unknownChangeTreeChildren } from './change-child-orphan-report.ts'
import {
  changeTreeComposeToken,
  changeTreeNameForToken,
  changeTreeToken,
} from './change-tree-child-name.ts'
import type { ChangeTreeRow } from './change-tree-recorded-rows.ts'
import type { ReconcilePassResult } from './reconciler.ts'

type OrphanReport = ReconcilePassResult['reports'][number]

const hasLocalComposeChild = (row: Pick<ChangeTreeRow, 'tree' | 'children'>): boolean =>
  Boolean(
    row.children?.some((child) => child.kind === 'compose' && child.machine === row.tree.machine),
  )

function declaredChildInventory(): {
  compose: boolean
  databaseNames: string[]
  errors: string[]
} {
  let compose = false
  const databaseNames: string[] = []
  const errors: string[] = []
  for (const project of projectsIncludingRetired()) {
    if (project.retiredAt && !existsSync(project.path)) continue
    try {
      const tool = resolvedWorktreeTool(project)
      if (!tool?.recipePath) continue
      const loaded = loadTrackedRecipe(project.path, tool.recipePath, Boolean(tool.recipeInferred))
      if (!loaded.ok) throw new Error(loaded.errors.join('; '))
      if (!loaded.recipe) continue
      compose ||= Boolean(loaded.recipe.compose)
      const listed = listChangeTreeDatabases(loaded.recipe, project.path)
      databaseNames.push(...listed.names)
      errors.push(...listed.errors)
    } catch (cause) {
      errors.push(cause instanceof Error ? cause.message : String(cause))
    }
  }
  return { compose, databaseNames, errors }
}

function listedChangeComposeProjects(): { names: string[]; error: string | null } {
  let result: ReturnType<typeof startBoundedSync>
  try {
    result = startBoundedSync([DOCKER_EXECUTABLE, 'compose', 'ls', '--all', '--format', 'json'], {
      budget: 'docker-probe',
    })
  } catch {
    return { names: [], error: 'docker compose ls could not inventory change-tree projects' }
  }
  if (result.exitCode !== 0)
    return { names: [], error: 'docker compose ls could not inventory change-tree projects' }
  const text = result.stdout.trim()
  if (!text) return { names: [], error: null }
  try {
    const decoded = JSON.parse(text) as { Name?: string }[] | { Name?: string }
    const rows = Array.isArray(decoded) ? decoded : [decoded]
    return {
      names: rows.flatMap((row) =>
        row.Name && changeTreeComposeToken(row.Name) ? [row.Name] : [],
      ),
      error: null,
    }
  } catch {
    return { names: [], error: 'docker compose ls returned malformed JSON' }
  }
}

export function childOrphanReports(
  rows: readonly Pick<ChangeTreeRow, 'tree' | 'children'>[],
  declared = declaredChildInventory(),
  inventory: {
    compose(): { names: string[]; error: string | null }
    ports(): { allocationKey: string; label: string }[]
  } = {
    compose: listedChangeComposeProjects,
    ports: () => recipePortBlockLeases(db()),
  },
): OrphanReport[] {
  const known = new Set(rows.map((row) => changeTreeToken(row.tree.id)))
  const composeDeclared = declared.compose || rows.some(hasLocalComposeChild)
  const compose = composeDeclared ? inventory.compose() : { names: [], error: null }
  const reports: OrphanReport[] = declared.errors.map((reason, index) => ({
    changeId: `inventory-${index}`,
    changeKey: 'change-child-inventory',
    kind: 'unknown',
    reason,
  }))
  if (compose.error)
    reports.push({
      changeId: 'inventory-compose',
      changeKey: 'change-child-inventory',
      kind: 'unknown',
      reason: compose.error,
    })
  for (const orphan of unknownChangeTreeChildren(known, {
    compose: compose.names,
    database: declared.databaseNames,
    ports: inventory.ports(),
  })) {
    reports.push({
      changeId: `unknown-${orphan.treeToken}`,
      changeKey: changeTreeNameForToken(orphan.treeToken),
      kind: `unknown-${orphan.kind}`,
      reason: `${orphan.kind} ${orphan.name} has no hosted tree row and was not deleted`,
    })
  }
  return reports
}
