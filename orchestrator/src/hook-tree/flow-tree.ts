// concern: selecting and checking the flow that owns a hook worktree

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { db } from '../database/db.ts'
import { worktreeListPorcelainZ } from '../git/git-environment.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { adoptDecision, treeIdentity } from '../lifecycle/tree-identity.ts'
import type { Project, ResolvedWorktreeTool } from '../project/projects.ts'
import { loadRecipeAtBase } from '../recipe/recipe-loader.ts'
import { phasedRecipeSteps, stepPlaceholders } from '../recipe/recipe-schema.ts'
import { machineId } from '../record/machine-identity.ts'
import { openProjectFlowRows } from '../workflow/current-flow.ts'
import { flowProjectClient } from '../workflow/flow-cursor-store.ts'
import { renewOwnedFlow } from '../workflow/workflow-lease-renewal.ts'
import { observedChangeWorktree } from '../worktree/worktree-inventory.ts'

export async function selectHookFlow(project: Project, cursor: number, session: string) {
  const row = (await openProjectFlowRows(db(), project.name)).find(({ id }) => id === cursor)
  if (!row)
    throw new Error(
      `no open flow ${cursor} in ${project.name}; run ${PLATFORM_SLUG} workflow cursors --project ${project.name} or use --key <KEY> for a legacy cursor`,
    )
  if (!row.listed_flow || row.workflow_key) {
    const key = row.workflow_key || '<KEY>'
    throw new Error(
      `cursor ${cursor} cannot take a taskless worktree; use ${PLATFORM_SLUG} tree create --name <text> --key ${key}`,
    )
  }
  const held = await renewOwnedFlow(
    { ...row, listed_flow: row.listed_flow, project: project.name },
    session,
    db(),
  )
  const { client, destination } = await flowProjectClient(project.name, db())
  return { change: held.listed_flow.change, service: lifecycleService(client), destination }
}

export function flowRecipe(project: Project, tool: ResolvedWorktreeTool, baseRef: string) {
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
  return recipe
}

export async function readyHookFlowTree(
  flow: Awaited<ReturnType<typeof selectHookFlow>>,
  project: Project,
) {
  const identity = treeIdentity(flow.change, project)
  const resources = await flow.service.resources({ changeId: flow.change.id }, flow.destination)
  const tree = resources.find(({ kind }) => kind === 'tree')
  if (tree?.desired !== 'present') return null
  if (tree.machine !== machineId())
    throw new Error(
      `flow ${flow.change.number} has its worktree on ${tree.machine}; run ${PLATFORM_SLUG} tree start there`,
    )
  if (tree.observed !== 'present') return null
  const observed = observedChangeWorktree(worktreeListPorcelainZ(project.path), identity.path)
  if (adoptDecision(identity, observed).kind !== 'adopt') return null
  const attempts = await flow.service.attempts({ changeId: flow.change.id }, flow.destination)
  const provision = attempts
    .filter(({ stage }) => stage === 'provision')
    .sort((a, b) => b.attempt - a.attempt)[0]
  if (provision?.status !== 'done') return null
  return { path: identity.path, branch: identity.branch, changeId: flow.change.id }
}
