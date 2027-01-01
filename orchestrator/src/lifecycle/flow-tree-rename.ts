// concern: in-place promotion of a taskless flow worktree branch

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type LifecycleChangeRecord,
  numberedFlowBranch,
} from '../../../shared/lifecycle-contract.ts'
import { observeBranchRefMutation } from '../branch/branch-ref-guard.ts'
import { writeTransaction } from '../database/db.ts'
import { gitRaw, worktreeListPorcelainZ } from '../git/git-environment.ts'
import { withWorktreeCreateLock, withWorktreeLease } from '../project/project-lock.ts'
import type { Project } from '../project/project-read.ts'
import { resolvedWorktreeTool } from '../project/projects.ts'
import { machineId } from '../record/machine-identity.ts'
import { observedChangeWorktree } from '../worktree/worktree-inventory.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import { ownsChangeTreeLock, treeIdentity } from './tree-identity.ts'

type FlowTree = {
  project: Project
  change: LifecycleChangeRecord
  service: LifecycleService
  destination: Parameters<LifecycleService['resources']>[1]
}

async function flowBranchTree(input: FlowTree, taskKey: string) {
  const { project, change, service, destination } = input
  if (change.number === null) return null
  const from = numberedFlowBranch(change.number, change.id)
  const identity = treeIdentity(
    { ...change, taskKey },
    {
      path: project.path,
      branchTemplate: resolvedWorktreeTool(project)?.branch,
    },
  )
  const localMachine = machineId()
  const tree = (await service.resources({ changeId: change.id }, destination)).find(
    (row) =>
      row.kind === 'tree' &&
      row.branch === from &&
      row.path !== null &&
      (row.machine !== localMachine || row.path === identity.path) &&
      row.desired === 'present' &&
      row.observed !== 'absent',
  )
  return tree ? { tree, from, identity } : null
}

function refuseBranchCollision(projectPath: string, branch: string): void {
  const observed = observeBranchRefMutation(projectPath, 'create', branch)
  if (observed.exactTip !== null || !observed.decision.allowed)
    throw new Error(
      `branch ${branch} already exists; choose another task or move that branch before retrying ${PLATFORM_SLUG} workflow task`,
    )
}

export async function precheckFlowTreeBranch(input: FlowTree, key: string): Promise<void> {
  const pending = await flowBranchTree(input, key)
  if (pending?.tree.machine === machineId())
    refuseBranchCollision(input.project.path, pending.identity.branch)
}

function renameRunRecords(database: Database, project: Project, from: string, to: string): void {
  writeTransaction(() => {
    database
      .query('UPDATE run SET branch=? WHERE project_record_id=? AND branch=?')
      .run(to, project.recordId, from)
    database
      .query('UPDATE run SET minted_branch=? WHERE project_record_id=? AND minted_branch=?')
      .run(to, project.recordId, from)
    database
      .query('UPDATE run SET branch_kept=? WHERE project_record_id=? AND branch_kept=?')
      .run(to, project.recordId, from)
    database
      .query(
        "UPDATE resource_claim SET allocation_key=? WHERE project_record_id=? AND kind='branch' AND allocation_key=?",
      )
      .run(`refs/heads/${to}`, project.recordId, `refs/heads/${from}`)
  }, database)
}

export async function finishFlowTreeRename(
  input: FlowTree & { database: Database; recordsOnly?: boolean },
) {
  const { project, change, service, destination, database } = input
  if (!change.taskKey || !change.ownerSession) return undefined
  const pending = await flowBranchTree(input, change.taskKey)
  if (!pending) return undefined
  const { from, tree, identity } = pending
  if (tree.machine !== machineId())
    return {
      line: `Machine ${tree.machine} will rename ${from} to ${identity.branch} on next use.`,
      branch: from,
    }
  const recorded = withWorktreeLease(
    project.path,
    identity.path,
    { session: change.ownerSession, what: 'rename flow tree' },
    () =>
      withWorktreeCreateLock(project.path, () => {
        const observed = observedChangeWorktree(worktreeListPorcelainZ(project.path), identity.path)
        if (!observed || !ownsChangeTreeLock(identity, observed))
          throw new Error(
            `cannot verify the flow lock at ${identity.path}; run ${PLATFORM_SLUG} change show ${change.id}`,
          )
        if (observed.branch === from) {
          if (input.recordsOnly) return false
          refuseBranchCollision(project.path, identity.branch)
          // branch-ref-guard: observeBranchRefMutation
          gitRaw(['branch', '-m', '--', from, identity.branch], identity.path)
        } else if (observed.branch !== identity.branch) {
          throw new Error(
            `unexpected branch at ${identity.path}; run ${PLATFORM_SLUG} change show ${change.id}`,
          )
        }
        renameRunRecords(database, project, from, identity.branch)
        return true
      }),
  )
  if (!recorded) return undefined
  await service.writeResourceObservation(
    tree.id,
    {
      session: change.ownerSession,
      machine: tree.machine,
      epoch: change.epoch,
      observed: tree.observed,
      renameBranch: { from, to: identity.branch },
    },
    destination,
  )
  return {
    branch: identity.branch,
    line: `Renamed ${from} to ${identity.branch} in ${identity.path}.`,
  }
}
