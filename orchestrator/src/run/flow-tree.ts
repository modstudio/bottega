// concern: selecting and checking the flow that owns a hook worktree

import { existsSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
} from '../../../shared/lifecycle-contract.ts'
import { db } from '../database/db.ts'
import { worktreeListPorcelainZ } from '../git/git-environment.ts'
import { setupRecoveryRemedy } from '../lifecycle/change-tree-ports.ts'
import { latestAttemptByStage } from '../lifecycle/lifecycle-next.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { adoptDecision, treeIdentity } from '../lifecycle/tree-identity.ts'
import { provisionAttemptAlive } from '../lifecycle/tree-liveness.ts'
import {
  type Project,
  type ResolvedWorktreeTool,
  resolvedWorktreeTool,
} from '../project/projects.ts'
import { loadRecipeAtBase } from '../recipe/recipe-loader.ts'
import { phasedRecipeSteps, stepPlaceholders } from '../recipe/recipe-schema.ts'
import { machineId } from '../record/machine-identity.ts'
import { flowProjectClient } from '../workflow/flow-cursor-store.ts'
import { renewFlowAtNumber } from '../workflow/flow-task.ts'
import { observedChangeWorktree } from '../worktree/worktree-inventory.ts'

export async function selectHookFlow(project: Project, cursor: number, session: string) {
  const held = await renewFlowAtNumber({
    project: project.name,
    cursor,
    session,
    database: db(),
  })
  const { client, destination } = await flowProjectClient(project.name, db())
  return { change: held.listed_flow.change, service: lifecycleService(client), destination }
}

export function refuseFlowRecipeUsingKey(
  project: Project,
  tool: ResolvedWorktreeTool,
  baseRef: string,
): void {
  const { recipe } = loadRecipeAtBase({
    recipePath: tool.recipePath!,
    recipeInferred: tool.recipeInferred,
    repoRoot: project.path,
    projectName: project.name,
    baseRef,
  })
  const needsKey = (step: unknown) => stepPlaceholders(step).some(({ name }) => name === 'key')
  const step = phasedRecipeSteps(recipe).find(({ step }) => needsKey(step))
  const service = recipe.services?.find(needsKey)
  const database = Object.entries(recipe.prepareDatabases ?? {}).find(([, step]) => needsKey(step))
  const provision = recipe.provision?.findIndex(needsKey) ?? -1
  const name =
    (step ? `${step.phase} ${step.step.name}` : null) ??
    service?.name ??
    database?.[0] ??
    (provision >= 0 ? `provision step ${provision + 1}` : null)
  const section = name ?? Object.entries(recipe).find(([, value]) => needsKey(value))?.[0]
  if (section)
    throw new Error(
      `recipe step ${section} uses the task key; run ${PLATFORM_SLUG} workflow task <KEY>`,
    )
}

type FlowTreeTarget = {
  change: LifecycleChangeRecord
  service: ReturnType<typeof lifecycleService>
  destination: { destinationSpaceId: string }
}

export async function inspectFlowTree(
  flow: FlowTreeTarget,
  project: Project,
  attempts?: readonly LifecycleAttemptRecord[],
) {
  const identity = treeIdentity(flow.change, {
    path: project.path,
    branchTemplate: resolvedWorktreeTool(project)?.branch,
  })
  const { path } = identity
  const resources = await flow.service.resources({ changeId: flow.change.id }, flow.destination)
  const tree = resources.find(({ kind }) => kind === 'tree')
  if (tree?.desired === 'present' && tree.machine !== machineId())
    throw new Error(
      `flow ${flow.change.number} has its worktree on ${tree.machine}; run ${PLATFORM_SLUG} tree start there`,
    )
  const history =
    attempts ?? (await flow.service.attempts({ changeId: flow.change.id }, flow.destination))
  const provision = latestAttemptByStage(history).get('provision')
  const adoption = adoptDecision(
    identity,
    observedChangeWorktree(worktreeListPorcelainZ(project.path), path),
  )
  if (
    existsSync(path) &&
    tree?.desired === 'present' &&
    tree.observed === 'present' &&
    adoption.kind === 'adopt' &&
    provision?.status === 'done'
  )
    return { path, ready: identity, recovery: null }
  const liveSetup =
    provision?.status === 'running' &&
    (!provision.idempotencyKey || provisionAttemptAlive(provision.idempotencyKey))
  const reason = adoption.kind === 'unknown' ? adoption.reason : 'worktree setup is unfinished'
  return {
    path,
    ready: null,
    recovery:
      existsSync(path) || liveSetup
        ? async () => `${reason}; ${await setupRecoveryRemedy(path)}`
        : null,
  }
}
