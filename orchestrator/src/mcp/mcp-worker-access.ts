// concern: mcp-worker-access
/** Bounds worker MCP resolution and policy trees to the recorded calling run. */

import { realpathSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { isWorkerEnvironment } from '../../../shared/caller-classification.ts'
import type { McpServerDeclaration } from '../../../shared/mcp-server-resolver.ts'
import { db } from '../database/db.ts'
import { type Project, projectByName, projects } from '../project/projects.ts'
import { resolveRunIdentifierOrNull } from '../run/run-identifier.ts'

export type WorkerMcpRun = {
  id: string
  number: number
  project: string
  tree: string | null
}

type WorkerAccessDependencies = {
  environment: Record<string, string | undefined>
  run(identifier: string): WorkerMcpRun | null
  project(name: string): Project | null
  register(): Project[]
  projectTrees(name: string): string[]
  realpath(path: string): string
}

function recordedRun(identifier: string): WorkerMcpRun | null {
  const database = db()
  const id = resolveRunIdentifierOrNull(database, identifier)
  if (!id) return null
  const row = database
    .query(
      `SELECT r.record_id AS id,r.number,p.name AS project,COALESCE(r.worktree,r.cwd) AS tree
       FROM run r JOIN project p ON p.record_id=r.project_record_id WHERE r.record_id=?`,
    )
    .get(id) as WorkerMcpRun | null
  return row ?? null
}

function recordedProjectTrees(name: string): string[] {
  return (
    db()
      .query(
        `SELECT COALESCE(r.worktree,r.cwd) AS tree FROM run r
         JOIN project p ON p.record_id=r.project_record_id
         WHERE p.name=? AND COALESCE(r.worktree,r.cwd) IS NOT NULL`,
      )
      .all(name) as Array<{ tree: string }>
  ).map(({ tree }) => tree)
}

const defaults: WorkerAccessDependencies = {
  environment: process.env,
  run: recordedRun,
  project: projectByName,
  register: projects,
  projectTrees: recordedProjectTrees,
  realpath: realpathSync,
}

export type WorkerGrantedDeclaredServer = {
  owner: string
  declaration: McpServerDeclaration
}

/** Select declared servers the run project's placement and worker allowlist grant. */
export function workerGrantedDeclaredServers(
  project: Project,
  register: readonly Project[],
): WorkerGrantedDeclaredServer[] {
  if (!project.settings.mcp?.servers?.length && project.name !== PLATFORM_SLUG) return []
  const allowed = project.settings.workerMcpServers
  const primary = project.settings.mcpServer ?? project.name
  return register
    .flatMap((owner) =>
      (owner.settings.mcp?.servers ?? []).flatMap((server) => {
        const placed =
          project.name === PLATFORM_SLUG || owner.name === project.name || server.sessions === 'all'
        const enabled = !allowed || allowed.includes(server.name) || server.name === primary
        return placed && enabled ? [{ owner: owner.name, declaration: server }] : []
      }),
    )
}

/** Refuse a worker that asks the public resolver for a server outside its run selection. */
export function assertWorkerMcpServerAccess(
  server: string,
  overrides: Partial<WorkerAccessDependencies> = {},
): WorkerMcpRun | null {
  const deps = { ...defaults, ...overrides }
  if (!isWorkerEnvironment(deps.environment)) return null
  const identifier = deps.environment.BOTTEGA_RUN_ID?.trim()
  const run = identifier ? deps.run(identifier) : null
  if (!run)
    throw new Error(
      `worker MCP access requires a resolvable BOTTEGA_RUN_ID; retry from the recorded worker run`,
    )
  const project = deps.project(run.project)
  if (!project)
    throw new Error(
      `worker run ${run.number} project ${JSON.stringify(run.project)} is not registered`,
    )
  const granted = workerGrantedDeclaredServers(project, deps.register())
    .map(({ declaration }) => declaration.name)
    .sort()
  if (!granted.includes(server))
    throw new Error(
      `MCP server ${JSON.stringify(server)} is not granted to worker run ${run.number}; granted servers: ${granted.length ? granted.join(', ') : '(none)'}`,
    )
  return run
}

/** Resolve a policy tree only when the register records it for the named project and caller. */
export function authorizedMcpPolicyTree(
  tree: string,
  project: string,
  overrides: Partial<WorkerAccessDependencies> = {},
): string {
  const deps = { ...defaults, ...overrides }
  let resolved: string
  try {
    resolved = deps.realpath(tree)
  } catch {
    throw new Error(
      `policy tree ${JSON.stringify(tree)} does not resolve; use a recorded run worktree`,
    )
  }
  if (isWorkerEnvironment(deps.environment)) {
    const identifier = deps.environment.BOTTEGA_RUN_ID?.trim()
    const run = identifier ? deps.run(identifier) : null
    if (!run?.tree)
      throw new Error(
        `worker policy tree requires a resolvable BOTTEGA_RUN_ID with a recorded worktree; retry from the recorded worker run`,
      )
    if (run.project !== project || deps.realpath(run.tree) !== resolved)
      throw new Error(
        `policy tree ${JSON.stringify(resolved)} is not the recorded worktree of worker run ${run.number}; use that run's worktree`,
      )
    return resolved
  }
  const registered = deps.project(project)
  if (registered && deps.realpath(registered.path) === resolved)
    throw new Error(
      `policy tree ${JSON.stringify(resolved)} is the registered main checkout; run ${PLATFORM_SLUG} run start from that project to create a worktree`,
    )
  const owned = deps.projectTrees(project).some((candidate) => {
    try {
      return deps.realpath(candidate) === resolved
    } catch {
      return false
    }
  })
  if (!owned)
    throw new Error(
      `policy tree ${JSON.stringify(resolved)} is not a recorded worktree of project ${JSON.stringify(project)}; run ${PLATFORM_SLUG} run start from that project to create one`,
    )
  return resolved
}
