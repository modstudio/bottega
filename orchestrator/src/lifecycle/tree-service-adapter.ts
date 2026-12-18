// concern: host adapter for on-demand change-tree services
/** Resolves a local run tree to its hosted lifecycle resource and starts its declared services. */

import { realpathSync } from 'node:fs'
import { db, sessionId } from '../database/db.ts'
import { projectByName } from '../project/project-read.ts'
import { recipeBrowserHost } from '../recipe/recipe-browser-host.ts'
import { recipeAllocationEnvironment, trackedRecipeVars } from '../recipe/tracked-recipe.ts'
import type { RecipeSnapshot } from '../recipe/tracked-recipe-types.ts'
import { machineId } from '../record/machine-identity.ts'
import { RecordApiRequestError, recordApiClient } from '../record/record-api-client.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'
import { type LifecycleService, lifecycleService } from './lifecycle-service.ts'
import {
  type StartTreeServiceResult,
  startTreeServices,
  treeServiceLeaseHeldError,
} from './tree-services.ts'

type RunTreeRow = {
  record_id: string
  worktree: string | null
  cwd: string
  branch: string | null
  launch_key: string | null
  launch_seed: string | null
  session_id: string | null
  recipe_snapshot: string | null
  project_name: string | null
}

function sameRealPath(left: string | null, right: string): boolean {
  if (!left) return false
  try {
    return realpathSync(left) === realpathSync(right)
  } catch {
    return false
  }
}

function runTreeRow(runId: string): RunTreeRow | null {
  return db()
    .query<RunTreeRow, [string]>(
      `SELECT root.record_id,root.worktree,root.cwd,root.branch,root.launch_key,root.launch_seed,
              root.session_id,root.recipe_snapshot,p.name project_name
       FROM run requested
       JOIN run root ON root.record_id=COALESCE(requested.parent_run_record_id,requested.record_id)
       LEFT JOIN project p ON p.record_id=root.project_record_id
       WHERE requested.record_id=?`,
    )
    .get(runId)
}

function runForTree(path: string): RunTreeRow | null {
  const resolved = realpathSync(path)
  const rows = db()
    .query<RunTreeRow, []>(
      `SELECT r.record_id,r.worktree,r.cwd,r.branch,r.launch_key,r.launch_seed,r.session_id,
              r.recipe_snapshot,p.name project_name
       FROM run r LEFT JOIN project p ON p.record_id=r.project_record_id
       WHERE r.parent_run_record_id IS NULL AND r.worktree IS NOT NULL
       ORDER BY r.started_at DESC`,
    )
    .all()
  return (
    rows.find((row) => {
      try {
        return row.worktree !== null && realpathSync(row.worktree) === resolved
      } catch {
        return false
      }
    }) ?? null
  )
}

async function takeTreeServiceLease(input: {
  lifecycle: ReturnType<typeof lifecycleService>
  change: { id: string; taskKey: string }
  ownerSession: string
  machine: string
  destination: Parameters<LifecycleService['resources']>[1]
}): Promise<Awaited<ReturnType<LifecycleService['takeLease']>>> {
  try {
    return await input.lifecycle.takeLease(
      input.change.id,
      { session: input.ownerSession, machine: input.machine, ttlSeconds: 900 },
      input.destination,
    )
  } catch (cause) {
    if (!(cause instanceof RecordApiRequestError && cause.code === 'lifecycle_write_fenced'))
      throw cause
    throw treeServiceLeaseHeldError(input.change.taskKey)
  }
}

function runTreeVars(row: RunTreeRow, snapshot: RecipeSnapshot, projectPath: string) {
  return trackedRecipeVars(
    {
      branch: row.branch ?? '',
      name: row.branch ?? '',
      base: snapshot.source.commit,
      key: row.launch_key ?? '',
      seed: row.launch_seed ?? '',
      path: row.worktree!,
      main: projectPath,
      browser_host: recipeBrowserHost(),
    },
    snapshot.allocations!,
    row.record_id,
  )
}

async function startResolvedRunTree(
  row: RunTreeRow,
  selected: readonly string[] | undefined,
  ownerSession: string,
): Promise<StartTreeServiceResult[]> {
  if (!row.worktree || !row.project_name || !row.recipe_snapshot)
    throw new Error(
      'tree has no recorded tracked recipe; start services from a provisioned writing tree',
    )
  const snapshot = JSON.parse(row.recipe_snapshot) as RecipeSnapshot
  const services = snapshot.recipe.services ?? []
  if (!services.length) throw new Error('tree declares no start-phase services')
  if (!snapshot.allocations) throw new Error('tree has no recorded allocations for its services')
  const project = projectByName(row.project_name)
  if (!project) throw new Error(`run project ${row.project_name} is not registered on this machine`)
  const hosted = recordApiClient()
  const destination = {
    destinationSpaceId: await requireProjectRecordDestination(
      project.name,
      project.settings,
      hosted,
    ),
  }
  const lifecycle = lifecycleService(hosted)
  const changes: Awaited<ReturnType<typeof lifecycle.list>>['items'] = []
  let after: string | undefined
  do {
    const page = await lifecycle.list(
      {
        projectId: project.recordId,
        ...(row.launch_key ? { taskKey: row.launch_key } : {}),
        after,
      },
      destination,
    )
    changes.push(...page.items)
    after = page.nextCursor ?? undefined
  } while (after)
  let matched:
    | {
        change: (typeof changes)[number]
        tree: Awaited<ReturnType<typeof lifecycle.resources>>[number]
      }
    | undefined
  for (const change of changes.filter((candidate) => candidate.outcome === null)) {
    const resources = await lifecycle.resources({ changeId: change.id }, destination)
    const tree = resources.find(
      (resource) => resource.kind === 'tree' && sameRealPath(resource.path, row.worktree!),
    )
    if (tree) {
      matched = { change, tree }
      break
    }
  }
  if (!matched) throw new Error(`tree ${row.worktree} has no active hosted lifecycle resource`)
  const machine = machineId()
  if (matched.tree.machine !== machine)
    throw new Error(`tree belongs to machine ${matched.tree.machine}, not ${machine}`)
  const lease = await takeTreeServiceLease({
    lifecycle,
    change: matched.change,
    ownerSession,
    machine,
    destination,
  })
  try {
    return await startTreeServices({
      treeRoot: row.worktree,
      treeName: row.branch ?? row.record_id,
      services,
      selected,
      allocations: snapshot.allocations,
      vars: runTreeVars(row, snapshot, project.path),
      environment: recipeAllocationEnvironment(snapshot.allocations, row.record_id),
      changeId: matched.change.id,
      tree: matched.tree,
      ownerSession,
      epoch: lease.epoch,
      destination,
      lifecycle,
    })
  } finally {
    await lifecycle.releaseLease(
      matched.change.id,
      { session: ownerSession, epoch: lease.epoch },
      destination,
    )
  }
}

/** Ask-server surface: the run id is the only tree selector. */
export async function startRunTreeServices(
  runId: string,
  selected?: readonly string[],
): Promise<StartTreeServiceResult[]> {
  const row = runTreeRow(runId)
  if (!row) throw new Error(`run ${runId} is not recorded`)
  if (!row.session_id) throw new Error(`run ${runId} has no owning session`)
  return startResolvedRunTree(row, selected, row.session_id)
}

/** CLI surface: path defaults at the command boundary and resolves only a recorded run tree. */
export async function startTreeServicesAtPath(
  path: string,
  selected?: readonly string[],
): Promise<StartTreeServiceResult[]> {
  const row = runForTree(path)
  if (!row) throw new Error(`${path} is not a recorded run worktree`)
  const owner = sessionId()
  if (!owner) throw new Error('tree service start requires an active session identity')
  return startResolvedRunTree(row, selected, owner)
}
