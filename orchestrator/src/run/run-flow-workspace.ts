// concern: observe and select the task's numbered flow worktree

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { inspectCheckout } from '../../../shared/git.ts'
import { db, sessionId } from '../database/db.ts'
import { realpathOrSpelled } from '../git/checkout-identity.ts'
import { gitContext } from '../git/git-environment.ts'
import { JOBS } from '../jobs/jobs.ts'
import { foreignChangeLeaseHeld } from '../lifecycle/change-lease.ts'
import { lifecycleLeaseHeldRefusal } from '../lifecycle/lifecycle-lease-refusal.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { projectAt } from '../project/projects.ts'
import { LifecycleLeaseHeldError } from '../record/record-api-client-lifecycle.ts'
import type { ResolvedTaskBranch } from '../route/failover.ts'
import { flowProjectClient } from '../workflow/flow-cursor-store.ts'
import { workflowCursorReference } from '../workflow/workflow-cursor-format.ts'
import { jobWritesRepo } from './branch-conversation-owner.ts'
import { inspectFlowTree } from './flow-tree.ts'
import { decideFlowWorkspace } from './run-flow-workspace-decision.ts'
import { createHookTree } from './run-hook-tree-provision.ts'

type Request = {
  cwd: string
  key?: string | null
  base?: string
  seed?: string
  continued?: boolean
  ownerSession?: string | null
}

type Workspace =
  | { kind: 'legacy' }
  | { kind: 'make'; cursor: number }
  | { kind: 'attach'; candidate: ResolvedTaskBranch }

function flowTreeDirtyPaths(path: string) {
  const checkout = inspectCheckout(path)
  if (checkout.cleanliness === 'indeterminate')
    throw new Error(
      `could not check uncommitted files in ${path}; run git -C ${JSON.stringify(path)} status and retry`,
    )
  return [...new Set([...checkout.dirtyTracked, ...checkout.untracked])]
}

export function assertFlowTreeClean(path: string) {
  const paths = flowTreeDirtyPaths(path)
  if (paths.length) refuseDirtyFlowTree(path, paths)
}

function refuseDirtyFlowTree(path: string, paths: string[]): never {
  throw new Error(
    `flow worktree ${path} has ${paths.length} uncommitted files: ${paths
      .slice(0, 10)
      .map((file) => JSON.stringify(file))
      .join(', ')}; commit them or move them away`,
  )
}

export function flowTreeWriter(path: string, except?: string): number | null {
  const rows = db()
    .query<{ record_id: string; number: number; job: string; worktree: string }, []>(
      "SELECT record_id, number, job, worktree FROM run WHERE worktree IS NOT NULL AND status IN ('running','asking') ORDER BY number",
    )
    .all()
  const canonical = realpathOrSpelled(path)
  return (
    rows.find(
      (row) =>
        row.record_id !== except &&
        jobWritesRepo(row.job, JOBS) &&
        realpathOrSpelled(row.worktree) === canonical,
    )?.number ?? null
  )
}

export function refuseFlowWriter(number: number): never {
  throw new Error(
    `live writing run ${number} is using the flow worktree; run ${PLATFORM_SLUG} run wait ${number}`,
  )
}

async function findTaskFlow(request: Request) {
  const project = projectAt(request.cwd)
  if (!project || !request.key || request.continued) return null
  const { client, destination } = await flowProjectClient(project.name, db(), undefined, true)
  let after: string | undefined
  const service = lifecycleService(client)
  do {
    const page = await client.listLifecycleChanges(
      { projectId: project.recordId, taskKey: request.key, open: true, after },
      destination,
    )
    const change = page.items.find(({ number }) => number !== null)
    if (change) return { change, project, destination, service }
    after = page.nextCursor ?? undefined
  } while (after !== undefined)
  return null
}

export async function selectRunFlowWorkspace(request: Request): Promise<Workspace> {
  const selected = await findTaskFlow(request)
  if (!selected) return { kind: 'legacy' }
  const { change, project, destination, service } = selected
  const session = request.ownerSession ?? sessionId()
  const foreignLease = foreignChangeLeaseHeld(change, session, Date.now())
  const attempts = foreignLease ? [] : await service.attempts({ changeId: change.id }, destination)
  const landed = attempts.some(({ stage, status }) => stage === 'land' && status === 'done')
  const { ready, path, recovery } =
    foreignLease || landed
      ? { ready: null, path: '', recovery: null }
      : await inspectFlowTree(selected, project, attempts)
  const explicitBase = request.base !== undefined
  const liveWriter = path && !(ready && explicitBase) ? flowTreeWriter(path) : null
  const facts = {
    foreignLease,
    landed,
    ready: !!ready,
    recoveryNeeded: !!recovery,
    liveWriter,
    dirtyPaths: ready && !explicitBase && liveWriter === null ? flowTreeDirtyPaths(path) : [],
  }
  switch (decideFlowWorkspace({ flow: facts, explicitBase, continued: false })) {
    case 'foreign-lease':
      throw lifecycleLeaseHeldRefusal(
        null,
        new LifecycleLeaseHeldError(change.ownerSession!, change.leaseUntil!),
        change.number,
      )
    case 'landed':
      throw new Error(
        `flow ${change.number} has landed; run ${PLATFORM_SLUG} workflow back <step> --reason "<why>"${workflowCursorReference(change.number!, project.name).cli}`,
      )
    case 'base':
      throw new Error(`flow ${change.number} already has a worktree at ${path}; leave out --base`)
    case 'writer':
      return refuseFlowWriter(facts.liveWriter!)
    case 'recover':
      throw new Error(`flow ${change.number} worktree ${path} kept: ${await recovery!()}`)
    case 'dirty':
      return refuseDirtyFlowTree(path, facts.dirtyPaths)
    case 'attach':
      return { kind: 'attach', candidate: flowBranchCandidate(project, ready!) }
    case 'make':
      return { kind: 'make', cursor: change.number! }
    default:
      throw new Error('invalid flow workspace decision')
  }
}

function flowBranchCandidate(
  project: NonNullable<ReturnType<typeof projectAt>>,
  tree: { path: string; branch: string; changeId: string },
): ResolvedTaskBranch {
  const tip = gitContext(tree.path, 'rev-parse', '--verify', 'HEAD^{commit}')
  if (!tip)
    throw new Error(
      `cannot read the tip of ${tree.branch}; check the flow worktree at ${tree.path}`,
    )
  return {
    branch: tree.branch,
    tip,
    commitCount: 0,
    mergeBase: tip,
    projectId: project.recordId,
    projectName: project.name,
    nominatingRuns: [],
    trunk: project.settings.trunk ?? 'main',
    worktreeOwnerJob: null,
    worktree: {
      path: tree.path,
      branch: tree.branch,
      base: tip,
      repoRoot: project.path,
      source: 'recipe',
      borrowedFlow: true,
    },
  }
}

export async function claimRunFlowWorkspace(request: Request) {
  const workspace = await selectRunFlowWorkspace(request)
  if (workspace.kind !== 'make') return workspace
  await createHookTree({
    cwd: request.cwd,
    name: `flow ${workspace.cursor}`,
    cursor: workspace.cursor,
    requireAbsent: true,
    base: request.base,
    seed: request.seed,
  })
  const attached = await selectRunFlowWorkspace({ ...request, base: undefined })
  if (attached.kind !== 'attach')
    throw new Error(`flow ${workspace.cursor} did not establish a ready worktree; retry run start`)
  return attached
}
