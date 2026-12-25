// concern: database template reclamation adapter
/** Reclaims rebuildable template databases and state artifacts from registered projects. */

import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { resolveStateRoot } from '../../../shared/state-directory.ts'
import { db } from '../database/db.ts'
import {
  DATABASE_TEMPLATE_HASH_STEM_LENGTH,
  databaseTemplateHashToken,
  databaseTemplateName,
} from '../lifecycle/change-tree-child-name.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import type { Project } from '../project/project-read.ts'
import { resolvedWorktreeTool } from '../project/projects.ts'
import { readConnectionValue } from './database-connection.ts'
import { runDatabaseClient } from './database-provision.ts'
import type { DatabaseAllocation } from './database-provision-plan.ts'
import {
  databaseTemplateDropCommand,
  databaseTemplateInventoryCommand,
  databaseTemplatePlan,
  retainedTemplateHashes,
  type TemplateManifest,
  templateStatePaths,
} from './database-template-plan.ts'
import { loadTrackedRecipe } from './recipe-loader.ts'
import type { PreparedDatabase, TrackedRecipe } from './recipe-schema.ts'
import type { RecipeSnapshot } from './tracked-recipe-types.ts'

export type TemplateReclamationReport =
  | { kind: 'template-reclaimed'; reason: string }
  | { kind: 'template-unknown'; reason: string; remedy: string }
type PreparedAllocation = DatabaseAllocation & {
  provision: NonNullable<DatabaseAllocation['provision']>
}
type TemplateReclamationDependencies = {
  liveHashes?: (projectRecordId: string) => Record<string, Set<string>>
  runClient?: typeof runDatabaseClient
  stateRoot?: string
}
const SWEEP_COMMAND = `${PLATFORM_SLUG} machine sweep`
const DATABASE_CLIENT_ERROR_LIMIT = 500

function databaseClientError(stderr: string, connectionValue: string): string {
  let detail = stderr.replace(/\s+/g, ' ').trim()
  try {
    const encoded = new URL(connectionValue).password
    const passwords = new Set([encoded])
    try {
      passwords.add(decodeURIComponent(encoded))
    } catch {}
    for (const password of passwords) {
      if (password) detail = detail.replaceAll(password, '[redacted]')
    }
  } catch {}
  if (!detail) return 'the database client gave no error'
  return detail.length > DATABASE_CLIENT_ERROR_LIMIT
    ? `${detail.slice(0, DATABASE_CLIENT_ERROR_LIMIT - 1)}…`
    : detail
}

function failedTemplateDropReport(
  name: string,
  stderr: string,
  connectionValue: string,
): TemplateReclamationReport {
  return {
    kind: 'template-unknown',
    reason: `template ${name} could not be dropped: ${databaseClientError(stderr, connectionValue)}`,
    remedy: `resolve the reported error and rerun \`${SWEEP_COMMAND}\``,
  }
}

export function registeredTemplateReclamationReports(
  projects: readonly Project[],
  dependencies: TemplateReclamationDependencies = {},
) {
  return projects.flatMap((project) => {
    try {
      return reclaimProjectDatabaseTemplates(project, dependencies).map((report) => ({
        project: project.name,
        kind: report.kind,
        reason: report.reason,
        ...('remedy' in report ? { remedy: report.remedy } : {}),
      }))
    } catch (cause) {
      return [
        {
          project: project.name,
          kind: 'template-unknown' as const,
          reason: `database templates for ${project.name} were not reclaimed: ${cause instanceof Error ? cause.message : String(cause)}`,
          remedy: `check the project's database connection file and rerun \`${SWEEP_COMMAND}\``,
        },
      ]
    }
  })
}

function liveTemplateHashes(projectRecordId: string): Record<string, Set<string>> {
  const rows = db()
    .query(
      `SELECT recipe_snapshot FROM run WHERE project_record_id=? AND resource_teardown IS NOT 'done' AND recipe_snapshot IS NOT NULL`,
    )
    .all(projectRecordId) as { recipe_snapshot: string }[]
  const hashes: Record<string, Set<string>> = {}
  for (const row of rows) {
    let snapshot: RecipeSnapshot
    try {
      snapshot = JSON.parse(row.recipe_snapshot) as RecipeSnapshot
    } catch {
      continue
    }
    for (const [key, hash] of Object.entries(snapshot.templateHashes ?? {})) {
      if (!hashes[key]) hashes[key] = new Set()
      hashes[key].add(hash)
    }
  }
  return hashes
}

function manifestsIn(directory: string): {
  manifests: TemplateManifest[]
  errors: { reason: string; remedy: string }[]
} {
  if (!existsSync(directory)) return { manifests: [], errors: [] }
  const manifests: TemplateManifest[] = []
  const errors: { reason: string; remedy: string }[] = []
  for (const name of readdirSync(directory).filter((entry) => entry.endsWith('.json'))) {
    try {
      manifests.push(JSON.parse(readFileSync(join(directory, name), 'utf8')) as TemplateManifest)
    } catch {
      const path = join(directory, name)
      errors.push({
        reason: `template manifest ${path} could not be read and was not removed`,
        remedy: `repair or remove ${path}, then rerun \`${SWEEP_COMMAND}\``,
      })
    }
  }
  return { manifests, errors }
}

function reclaimManifest(input: {
  project: Project
  key: string
  manifest: TemplateManifest
  allocation: PreparedAllocation
  connectionValue: string
  runClient: typeof runDatabaseClient
  stateRoot: string
  attemptedNames: Set<string>
}): TemplateReclamationReport {
  const { project, key, manifest, allocation } = input
  const started = performance.now()
  const paths = templateStatePaths(input.stateRoot, project.name, key, manifest.hash)
  const engine = allocation.engine as 'postgres' | 'mariadb'
  const plan = databaseTemplatePlan({
    engine,
    project: project.name,
    databaseKey: key,
    hash: manifest.hash,
    dumpPath: paths.dump,
  })
  input.attemptedNames.add(plan.name)
  const dropped = input.runClient({
    command: plan.drop,
    engine,
    connectionValue: input.connectionValue,
    exec: allocation.provision.exec,
    cwd: project.path,
  })
  if (dropped.exitCode !== 0)
    return failedTemplateDropReport(plan.name, dropped.stderr, input.connectionValue)
  rmSync(paths.manifest, { force: true })
  rmSync(paths.dump, { force: true })
  return {
    kind: 'template-reclaimed',
    reason: `removed ${plan.name}${manifest.engine === 'mariadb' ? ` and ${paths.dump}` : ''} in ${(performance.now() - started).toFixed(1)}ms`,
  }
}

function reclaimUnrecordedDatabases(input: {
  project: Project
  key: string
  allocation: PreparedAllocation
  connectionValue: string
  keep: ReadonlySet<string>
  runClient: typeof runDatabaseClient
  attemptedNames: Set<string>
}): TemplateReclamationReport[] {
  const { project, key, allocation } = input
  const engine = allocation.engine as 'postgres' | 'mariadb'
  const retained = new Set(
    [...input.keep].map((hash) => databaseTemplateName(project.name, key, hash)),
  )
  const inventory = input.runClient({
    command: databaseTemplateInventoryCommand({ engine, project: project.name, databaseKey: key }),
    engine,
    connectionValue: input.connectionValue,
    exec: allocation.provision.exec,
    cwd: project.path,
  })
  if (inventory.exitCode !== 0)
    return [
      {
        kind: 'template-unknown',
        reason: `template database inventory failed for ${project.name}/${key}`,
        remedy: `check ${allocation.provision.connection.file ?? '.env'} and rerun \`${SWEEP_COMMAND}\``,
      },
    ]
  const reports: TemplateReclamationReport[] = []
  for (const name of new TextDecoder().decode(inventory.stdout).split(/\r?\n/).filter(Boolean)) {
    if (
      retained.has(name) ||
      input.attemptedNames.has(name) ||
      !databaseTemplateHashToken(name, project.name, key)
    )
      continue
    input.attemptedNames.add(name)
    const started = performance.now()
    const dropped = input.runClient({
      command: databaseTemplateDropCommand(engine, name),
      engine,
      connectionValue: input.connectionValue,
      exec: allocation.provision.exec,
      cwd: project.path,
    })
    reports.push(
      dropped.exitCode === 0
        ? {
            kind: 'template-reclaimed',
            reason: `removed ${name} in ${(performance.now() - started).toFixed(1)}ms`,
          }
        : failedTemplateDropReport(name, dropped.stderr, input.connectionValue),
    )
  }
  return reports
}

function reclaimDumpFiles(
  directory: string,
  keep: ReadonlySet<string>,
): TemplateReclamationReport[] {
  if (!existsSync(directory)) return []
  const retained = new Set(
    [...keep].map((hash) => hash.slice(0, DATABASE_TEMPLATE_HASH_STEM_LENGTH)),
  )
  return readdirSync(directory)
    .filter((file) => file.endsWith('.sql') && !retained.has(file.slice(0, -4)))
    .map((file) => {
      const path = join(directory, file)
      rmSync(path, { force: true })
      return { kind: 'template-reclaimed' as const, reason: `removed ${path} in 0.0ms` }
    })
}

function reclaimPreparedDatabase(input: {
  project: Project
  recipe: TrackedRecipe
  live: Record<string, Set<string>>
  key: string
  declaration: PreparedDatabase
  dependencies: TemplateReclamationDependencies
  attemptedNames: Set<string>
}): TemplateReclamationReport[] {
  const { project, recipe, live, key, declaration, dependencies, attemptedNames } = input
  const allocation = recipe.allocate?.databases?.[key]
  if (!allocation?.provision || !['postgres', 'mariadb'].includes(allocation.engine)) return []
  const state = templateStatePaths(
    dependencies.stateRoot ?? resolveStateRoot(process.env),
    project.name,
    key,
    declaration.schemaHash,
  )
  const listed = manifestsIn(state.directory)
  const reports: TemplateReclamationReport[] = listed.errors.map(({ reason, remedy }) => ({
    kind: 'template-unknown',
    reason,
    remedy,
  }))
  const keep = retainedTemplateHashes({
    current: declaration.schemaHash,
    manifests: listed.manifests.filter((row) => row.databaseKey === key),
    live: live[key] ?? new Set(),
  })
  const connection = readConnectionValue(project.path, {
    ...allocation.provision.connection,
    file: allocation.provision.connection.file ?? '.env',
  })
  if (!connection.ok)
    return [
      ...reports,
      {
        kind: 'template-unknown',
        reason: `database template ${project.name}/${key}: ${connection.detail}`,
        remedy: `check ${allocation.provision.connection.file ?? '.env'} and rerun \`${SWEEP_COMMAND}\``,
      },
    ]
  for (const manifest of listed.manifests) {
    const name = databaseTemplateName(project.name, key, manifest.hash)
    if (manifest.databaseKey !== key || keep.has(manifest.hash) || attemptedNames.has(name))
      continue
    const report = reclaimManifest({
      project,
      key,
      manifest,
      allocation: { ...allocation, provision: allocation.provision },
      connectionValue: connection.value,
      runClient: dependencies.runClient ?? runDatabaseClient,
      stateRoot: dependencies.stateRoot ?? resolveStateRoot(process.env),
      attemptedNames,
    })
    reports.push(report)
    if (report.kind === 'template-unknown') keep.add(manifest.hash)
  }
  const preparedAllocation = { ...allocation, provision: allocation.provision }
  reports.push(
    ...reclaimUnrecordedDatabases({
      project,
      key,
      allocation: preparedAllocation,
      connectionValue: connection.value,
      keep,
      runClient: dependencies.runClient ?? runDatabaseClient,
      attemptedNames,
    }),
  )
  reports.push(...reclaimDumpFiles(state.directory, keep))
  return reports
}

function reclaimProjectDatabaseTemplates(
  project: Project,
  dependencies: TemplateReclamationDependencies,
): TemplateReclamationReport[] {
  return withWorktreeCreateLock(project.path, () => {
    const tool = resolvedWorktreeTool(project)
    if (!tool?.recipePath) return []
    const loaded = loadTrackedRecipe(
      project.path,
      tool.recipePath,
      Boolean(tool.recipeInferred),
      project.name,
    )
    if (!loaded.ok || !loaded.recipe)
      return loaded.ok
        ? []
        : loaded.errors.map((reason) => ({
            kind: 'template-unknown' as const,
            reason,
            remedy: `repair ${tool.recipePath}, then rerun \`${SWEEP_COMMAND}\``,
          }))
    const reports: TemplateReclamationReport[] = []
    const live = (dependencies.liveHashes ?? liveTemplateHashes)(project.recordId)
    const attemptedNames = new Set<string>()
    for (const [key, declaration] of Object.entries(loaded.recipe.prepareDatabases ?? {})) {
      reports.push(
        ...reclaimPreparedDatabase({
          project,
          recipe: loaded.recipe,
          live,
          key,
          declaration,
          dependencies,
          attemptedNames,
        }),
      )
    }
    return reports
  })
}
