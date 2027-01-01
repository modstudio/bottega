// concern: checks before opening another round of a landed flow
import type { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import { observeGitRef } from '../git/git-environment.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { type ChangeTreeProject, treeIdentity } from '../lifecycle/tree-identity.ts'
import { liveClaimsForTree, provisionAttemptAlive } from '../lifecycle/tree-liveness.ts'
import { resolvedWorktreeTool } from '../project/project-worktree-resolution.ts'
import { TERMINAL_RUN_STATUS_SQL } from '../run/run-status.ts'
import type { FlowCursorRow } from './flow-cursor-row.ts'
import type { flowProjectClient } from './flow-cursor-store.ts'

function repeatsRoundBranch(
  change: LifecycleChangeRecord,
  nextId: string,
  project: ChangeTreeProject,
  used: readonly string[],
) {
  return used.includes(treeIdentity({ ...change, id: nextId }, project).branch)
}

export async function checkRoundReady(
  row: FlowCursorRow,
  nextId: string,
  selected: Awaited<ReturnType<typeof flowProjectClient>>,
  database: Database,
) {
  const { client, destination, project } = selected
  const change = row.position.change
  const branchTemplate = resolvedWorktreeTool(project)?.branch
  const projectTree = { path: project.path, branchTemplate }
  const service = lifecycleService(client)
  const resources = await service.resources({ changeId: change.id }, destination)
  const tree = resources.find(({ kind }) => kind === 'tree')
  const args = JSON.parse(row.args) as { branch?: string; worktree?: string }
  const recordedBranch = tree?.branch ?? args.branch
  const previous = treeIdentity(change, projectTree)
  const branch = recordedBranch ?? previous.branch
  if (repeatsRoundBranch(change, nextId, projectTree, [previous.branch, branch])) {
    const settings = JSON.stringify({ worktree: { branch: '{key}-orch-{id}' } })
    throw new Error(
      `project ${project.name} branch template ${branchTemplate ?? 'orch/{id}'} repeats ${branch}. Run ${PLATFORM_SLUG} project set ${project.name} --settings '${settings}'`,
    )
  }
  const run = database
    .query<{ number: number }, [string, string, string | null]>(
      `SELECT number FROM run WHERE project_record_id=? AND status NOT IN ${TERMINAL_RUN_STATUS_SQL}
      AND (cursor_record_id=? OR launch_key=?) LIMIT 1`,
    )
    .get(project.recordId, change.id, change.taskKey)
  if (run)
    throw new Error(
      `flow ${row.id} still has live run #${run.number}. Wait for it with ${PLATFORM_SLUG} run wait ${run.number}, or end it with ${PLATFORM_SLUG} run stop ${run.number}`,
    )
  const claims = await Promise.all(
    resources.map(async ({ id }) =>
      liveClaimsForTree({
        claims: await service.claims({ resourceId: id }, destination),
        attemptAlive: provisionAttemptAlive,
      }),
    ),
  )
  const left = resources
    .filter(({ observed, observedAt }) => observed !== 'absent' || observedAt === null)
    .map(({ kind, path, name, id }) => `${kind} ${path ?? name ?? id}`)
  const path = tree?.path ?? args.worktree ?? previous.path
  if (existsSync(path)) left.push(`worktree ${path}`)
  if (observeGitRef(project.path, `refs/heads/${branch}`).outcome !== 'absent')
    left.push(`branch ${branch} has no confirmed absence`)
  for (const { liveClaims } of claims)
    for (const claim of liveClaims) left.push(`live ${claim.holderKind} ${claim.holderId}`)
  if (left.length)
    throw new Error(
      `flow ${row.id} still has ${left.join(', ')}. Run ${PLATFORM_SLUG} tree ship-cleanup ${branch}`,
    )
}
