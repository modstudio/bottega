// concern: host adapter for on-demand change-tree services
/** Resolves a local run tree to its hosted lifecycle resource and starts its declared services. */

import { realpathSync } from 'node:fs'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal, renderRefusalLine } from '../../../shared/refusal.ts'
import { db, sessionId } from '../database/db.ts'
import { projectByName } from '../project/project-read.ts'
import { recipeBrowserHost } from '../recipe/recipe-browser-host.ts'
import { recipeTreeName } from '../recipe/recipe-lifecycle.ts'
import { recipeAllocationEnvironment, trackedRecipeVars } from '../recipe/tracked-recipe.ts'
import type { RecipeSnapshot } from '../recipe/tracked-recipe-types.ts'
import { lifecycleProjectClient } from '../record/lifecycle-client-selection.ts'
import { machineId } from '../record/machine-identity.ts'
import { RecordApiRequestError } from '../record/record-api-client.ts'
import { openProjectFlowRows } from '../workflow/current-flow.ts'
import { flowAtNumber } from '../workflow/flow-task.ts'
import { renewOwnedFlow } from '../workflow/workflow-lease-renewal.ts'
import { changeLabel } from './change-label.ts'
import { finishFlowTreeRename } from './flow-tree-rename.ts'
import { type LifecycleService, lifecycleService } from './lifecycle-service.ts'
import { createTreeServiceConfinement } from './tree-service-confinement.ts'
import {
  type StartTreeServiceResult,
  startTreeServices,
  treeServiceLeaseHeldError,
  treeServiceLogDirectory,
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
  agent: string
}
type ReadyServiceSnapshot = RecipeSnapshot & {
  allocations: NonNullable<RecipeSnapshot['allocations']>
  recipe: RecipeSnapshot['recipe'] & {
    services: NonNullable<RecipeSnapshot['recipe']['services']>
  }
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
              root.session_id,root.recipe_snapshot,p.name project_name,root.agent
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
              r.recipe_snapshot,p.name project_name,r.agent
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
}): Promise<number> {
  try {
    const lease = await input.lifecycle.takeLease(
      input.change.id,
      { session: input.ownerSession, machine: input.machine, ttlSeconds: 900 },
      input.destination,
    )
    return lease.epoch
  } catch (cause) {
    if (!(cause instanceof RecordApiRequestError && cause.code === 'lifecycle_write_fenced'))
      throw cause
    throw treeServiceLeaseHeldError(input.change.taskKey)
  }
}

export function runTreeVars(row: RunTreeRow, snapshot: RecipeSnapshot, projectPath: string) {
  return trackedRecipeVars(
    {
      branch: row.branch ?? '',
      name: recipeTreeName(row.worktree!),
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

export function treeServiceUnregisteredProjectError(projectName: string): Error {
  return new Error(
    renderRefusalLine(
      refusal(
        'tree.service-project-unregistered',
        `run project ${projectName} is not registered on this machine`,
        { kind: 'command', argv: [PLATFORM_SLUG, 'project', 'list'] },
      ),
    ),
  )
}

function serviceSnapshot(row: RunTreeRow): ReadyServiceSnapshot {
  if (!row.worktree || !row.project_name || !row.recipe_snapshot)
    throw new Error(
      renderRefusalLine(
        refusal('tree.service-recipe-missing', 'tree has no recorded tracked recipe', {
          kind: 'edit',
          text: 'start services from a provisioned writing tree',
        }),
      ),
    )
  const snapshot = JSON.parse(row.recipe_snapshot) as RecipeSnapshot
  if (!snapshot.recipe.services?.length)
    throw new Error(
      renderRefusalLine(
        refusal('tree.service-none-declared', 'tree declares no start-phase services', {
          kind: 'edit',
          text: 'declare phases.start.services in the tracked worktree recipe',
        }),
      ),
    )
  if (!snapshot.allocations)
    throw new Error(
      renderRefusalLine(
        refusal('tree.service-allocations-missing', 'tree has no recorded service allocations', {
          kind: 'edit',
          text: 'recreate the writing tree so its declared allocations are recorded',
        }),
      ),
    )
  return snapshot as ReadyServiceSnapshot
}

async function activeRecordedTree(input: {
  row: RunTreeRow & { worktree: string }
  project: NonNullable<ReturnType<typeof projectByName>>
  lifecycle: ReturnType<typeof lifecycleService>
  destination: Parameters<LifecycleService['resources']>[1]
}) {
  const changes: Awaited<ReturnType<typeof input.lifecycle.list>>['items'] = []
  let after: string | undefined
  do {
    const page = await input.lifecycle.list(
      {
        projectId: input.project.recordId,
        ...(input.row.launch_key ? { taskKey: input.row.launch_key } : {}),
        after,
      },
      input.destination,
    )
    changes.push(...page.items)
    after = page.nextCursor ?? undefined
  } while (after)
  for (const change of changes.filter((candidate) => candidate.outcome === null)) {
    const resources = await input.lifecycle.resources({ changeId: change.id }, input.destination)
    const tree = resources.find(
      (resource) => resource.kind === 'tree' && sameRealPath(resource.path, input.row.worktree),
    )
    if (tree) return { change, tree }
  }
  throw new Error(
    renderRefusalLine(
      refusal(
        'tree.service-resource-missing',
        `tree ${input.row.worktree} has no active hosted lifecycle resource`,
        { kind: 'edit', text: 'reconcile or recreate the writing tree, then retry' },
      ),
    ),
  )
}

function requireTreeServiceMachine(treeMachine: string, machine: string): void {
  if (treeMachine !== machine)
    throw new Error(
      renderRefusalLine(
        refusal(
          'tree.service-wrong-machine',
          `tree belongs to machine ${treeMachine}, not ${machine}`,
          { kind: 'edit', text: `run the service start on machine ${treeMachine}` },
        ),
      ),
    )
}

async function renewFlowTreeLease(
  project: string,
  flowNumber: number,
  changeId: string,
  ownerSession: string,
) {
  const database = db()
  const rows = await openProjectFlowRows(database, project)
  const row = flowAtNumber(
    rows.filter(({ record_id }) => record_id === changeId),
    {
      project,
      cursor: flowNumber,
    },
  )
  const held = await renewOwnedFlow({ ...row, project }, ownerSession, database)
  return held.listed_flow.change
}

type LabeledTreeServiceResult = StartTreeServiceResult & { flow?: number }

async function startResolvedRunTree(
  row: RunTreeRow,
  selected: readonly string[] | undefined,
  ownerSession: string,
): Promise<LabeledTreeServiceResult[]> {
  const snapshot = serviceSnapshot(row)
  const worktree = row.worktree!
  const projectName = row.project_name!
  const project = projectByName(projectName)
  if (!project) throw treeServiceUnregisteredProjectError(projectName)
  const { client, destination } = await lifecycleProjectClient(project)
  const lifecycle = lifecycleService(client)
  const matched = await activeRecordedTree({
    row: { ...row, worktree },
    project,
    lifecycle,
    destination,
  })
  const machine = machineId()
  requireTreeServiceMachine(matched.tree.machine, machine)
  const flowNumber = matched.change.number
  if (flowNumber === null) requireTreeServiceCliOwner(row.session_id, ownerSession)
  const change =
    flowNumber === null
      ? matched.change
      : await renewFlowTreeLease(projectName, flowNumber, matched.change.id, ownerSession)
  const epoch =
    flowNumber === null
      ? await takeTreeServiceLease({
          lifecycle,
          change: { id: change.id, taskKey: changeLabel(change) },
          ownerSession,
          machine,
          destination,
        })
      : change.epoch
  try {
    const renamed = await finishFlowTreeRename({
      project,
      change: { ...change, ownerSession, epoch },
      service: lifecycle,
      destination,
      database: db(),
    })
    if (renamed) row = { ...row, branch: renamed.branch }
    const treeName = flowNumber === null ? (row.branch ?? row.record_id) : `flow ${flowNumber}`
    const logDirectory = treeServiceLogDirectory(treeName)
    const serviceAddresses = Object.values(snapshot.allocations.ports).map(
      (port) => `127.0.0.1:${port}`,
    )
    const results = await startTreeServices({
      treeRoot: worktree,
      treeName,
      services: snapshot.recipe.services,
      selected,
      allocations: snapshot.allocations,
      vars: runTreeVars({ ...row, launch_key: change.taskKey }, snapshot, project.path),
      environment: recipeAllocationEnvironment(snapshot.allocations, row.record_id),
      confinement: createTreeServiceConfinement({
        runId: row.record_id,
        worktree,
        agent: row.agent,
        project,
        serviceAddresses,
        logDirectory,
      }),
      changeId: change.id,
      tree: matched.tree,
      ownerSession,
      epoch,
      destination,
      lifecycle,
    })
    if (flowNumber === null) return results
    return results.map((result) => ({ ...result, flow: flowNumber }))
  } finally {
    if (flowNumber === null)
      await lifecycle.releaseLease(change.id, { session: ownerSession, epoch }, destination)
  }
}

/** Ask-server surface: the run id is the only tree selector. */
export async function startRunTreeServices(
  runId: string,
  selected?: readonly string[],
): Promise<StartTreeServiceResult[]> {
  const row = runTreeRow(runId)
  if (!row)
    throw new Error(
      renderRefusalLine(
        refusal('tree.service-run-missing', `run ${runId} is not recorded`, {
          kind: 'edit',
          text: 'retry from a recorded writing run',
        }),
      ),
    )
  if (!row.session_id)
    throw new Error(
      renderRefusalLine(
        refusal('tree.service-owner-missing', `run ${runId} has no owning session`, {
          kind: 'edit',
          text: 'retry from a writing run with an owning session',
        }),
      ),
    )
  return startResolvedRunTree(row, selected, row.session_id)
}

export function requireTreeServiceCliOwner(
  owningSession: string | null,
  callingSession: string,
): void {
  if (owningSession === callingSession) return
  throw new Error(
    renderRefusalLine(
      refusal(
        'tree.service-session-owner-mismatch',
        `tree belongs to session ${owningSession ?? 'unknown'}, not calling session ${callingSession}`,
        { kind: 'edit', text: `run the command from owning session ${owningSession ?? 'unknown'}` },
      ),
    ),
  )
}

/** CLI surface: path defaults at the command boundary and resolves only a recorded run tree. */
export async function startTreeServicesAtPath(
  path: string,
  selected?: readonly string[],
): Promise<LabeledTreeServiceResult[]> {
  const row = runForTree(path)
  if (!row)
    throw new Error(
      renderRefusalLine(
        refusal('tree.service-worktree-unrecorded', `${path} is not a recorded run worktree`, {
          kind: 'edit',
          text: 'run the command inside a recorded writing worktree',
        }),
      ),
    )
  const owner = sessionId()
  if (!owner)
    throw new Error(
      renderRefusalLine(
        refusal(
          'tree.service-session-missing',
          'tree service start requires an active session identity',
          { kind: 'edit', text: `run the command from an active ${PLATFORM_NAME} session` },
        ),
      ),
    )
  return startResolvedRunTree(row, selected, owner)
}

/** Start-phase services are optional for a review tree. */
export async function startHookFlowServices(
  path: string,
  session: string,
): Promise<StartTreeServiceResult[]> {
  const row = runForTree(path)
  if (!row?.recipe_snapshot) return []
  const snapshot = JSON.parse(row.recipe_snapshot) as RecipeSnapshot
  return snapshot.recipe.services?.length ? startResolvedRunTree(row, undefined, session) : []
}
