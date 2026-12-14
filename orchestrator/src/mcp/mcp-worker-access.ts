// concern: mcp-worker-access
/** Bounds worker MCP resolution and policy trees to the recorded calling run. */

import { realpathSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { isWorkerEnvironment } from '../../../shared/caller-classification.ts'
import { db } from '../database/db.ts'
import { resolveRecordedRunJob } from '../jobs/jobs.ts'
import {
  type Project,
  projectByName,
  projects,
  workerGrantedDeclaredServers,
} from '../project/projects.ts'
import { resolveRunIdentifierOrNull } from '../run/run-identifier.ts'
import { runTreeSql } from '../run/run-tree.ts'

export type WorkerMcpRun = {
  id: string
  number: number
  project: string
  tree: string | null
  job: string
  branch: string | null
  minted_branch: string | null
}

export type WorkerAccessDependencies = {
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
      `SELECT r.record_id AS id,r.number,p.name AS project,${runTreeSql('r')} AS tree,
              r.job,r.branch,r.minted_branch
       FROM run r JOIN project p ON p.record_id=r.project_record_id WHERE r.record_id=?`,
    )
    .get(id) as WorkerMcpRun | null
  return row ?? null
}

const WORKER_LAUNCH_ENTRY_ADVICE =
  'a worker reaches project servers only through its launch entries'

function workerRun(deps: WorkerAccessDependencies): WorkerMcpRun | null {
  if (!isWorkerEnvironment(deps.environment)) return null
  const identifier = deps.environment.BOTTEGA_RUN_ID?.trim()
  const run = identifier ? deps.run(identifier) : null
  if (!run)
    throw new Error(
      `worker MCP access requires a resolvable BOTTEGA_RUN_ID; ${WORKER_LAUNCH_ENTRY_ADVICE}`,
    )
  return run
}

/** Require a worker connect invocation to use no more authority than its recorded run. */
export function assertWorkerMcpConnectPolicy(
  policy: 'reader' | 'writer' | null,
  tree?: string,
  overrides: Partial<WorkerAccessDependencies> = {},
): WorkerMcpRun | null {
  const deps = { ...defaults, ...overrides }
  const run = workerRun(deps)
  if (!run) return null
  if (!policy)
    throw new Error(`worker MCP connect requires --policy; ${WORKER_LAUNCH_ENTRY_ADVICE}`)
  if (!tree)
    throw new Error(
      "worker MCP connect requires --tree with --policy; pass --tree <this run's recorded worktree>",
    )
  if (policy === 'writer' && !resolveRecordedRunJob(run).writesRepo)
    throw new Error(
      `worker run ${run.number} does not write the repository and may not use --policy writer; ${WORKER_LAUNCH_ENTRY_ADVICE}`,
    )
  return run
}

/** Workers receive authenticated MCP only through their policy-filtered launch entries. */
export function assertWorkerMcpHeadersAccess(
  overrides: Partial<WorkerAccessDependencies> = {},
): void {
  const deps = { ...defaults, ...overrides }
  if (!isWorkerEnvironment(deps.environment)) return
  throw new Error(
    'MCP headers are unavailable in a worker; a worker reaches project servers only through its launch entries',
  )
}

function recordedProjectTrees(name: string): string[] {
  return (
    db()
      .query(
        `SELECT ${runTreeSql('r')} AS tree FROM run r
         JOIN project p ON p.record_id=r.project_record_id
         WHERE p.name=? AND ${runTreeSql('r')} IS NOT NULL`,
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

/** Refuse a worker that asks the public resolver for a server outside its run selection. */
export function assertWorkerMcpServerAccess(
  server: string,
  overrides: Partial<WorkerAccessDependencies> = {},
): WorkerMcpRun | null {
  const deps = { ...defaults, ...overrides }
  const run = workerRun(deps)
  if (!run) return null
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
