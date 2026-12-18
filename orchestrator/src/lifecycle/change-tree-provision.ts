// concern: lifecycle change tree provisioning
/** Provisions recorded children into an already-created hosted change tree. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import { tryWriteContention } from '../database/db.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import type { WorktreeTool } from '../project/projects.ts'
import { recipeBrowserHost } from '../recipe/recipe-browser-host.ts'
import { loadTrackedRecipe } from '../recipe/recipe-loader.ts'
import { PORT_BLOCK_SIZE, type TrackedRecipe } from '../recipe/recipe-schema.ts'
import {
  changeTreeTrackedAllocator,
  provisionTrackedRecipeInExistingTree,
} from '../recipe/tracked-recipe.ts'
import type { PortBlockProbe } from '../resources/resource-claims.ts'
import type {
  ClaimRecipePort,
  RecordRecipeResource,
  RecordWorktree,
} from '../worktree/worktree-create.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import {
  changeTreeComposeName,
  changeTreeDatabaseName,
  changeTreeToken,
} from './change-tree-child-name.ts'
import {
  type ChildUndoResult,
  type HostedChild,
  teardownHostedChangeTreeChildren,
} from './change-tree-teardown.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import { portPassesBindProbe } from './port-block-probe.ts'

type Child = HostedChild & {
  id: string
  kind: 'ports' | 'compose' | 'database'
  name: string
  observed: 'unknown'
  undo: unknown
}
type PortChild = Child & { kind: 'ports'; undo: { start: number | null; size: number } }

export type ChangeTreeProvisionInput = {
  projectName?: string
  worktree: Worktree
  tree: LifecycleResourceRecord
  tool: WorktreeTool
  runId: string
  changeId: string
  epoch: number
  ownerSession: string
  destination: Parameters<LifecycleService['attempts']>[1]
  service: LifecycleService
  record: RecordWorktree
  recordRecipeResource: RecordRecipeResource
  claimRecipePort: ClaimRecipePort
  recipe?: TrackedRecipe
  probe?: PortBlockProbe
  provision?: typeof provisionTrackedRecipeInExistingTree
  composeUndo?: (child: HostedChild) => ChildUndoResult
  databaseUndo?: (child: HostedChild) => ChildUndoResult
}

async function writeChild(
  input: ChangeTreeProvisionInput,
  child: { kind: Child['kind']; name: string; undo: unknown },
): Promise<Child> {
  const written = await input.service.writeResourceIntent(
    input.changeId,
    {
      session: input.ownerSession,
      epoch: input.epoch,
      machine: input.tree.machine,
      parentId: input.tree.id,
      name: child.name,
      kind: child.kind,
      desired: 'present',
      observed: 'unknown',
      undo: child.undo,
    },
    input.destination,
  )
  return {
    id: written.id,
    kind: child.kind,
    name: child.name,
    observed: 'unknown',
    undo: child.undo,
  }
}

async function recordChildren(input: ChangeTreeProvisionInput, recipe: TrackedRecipe) {
  const children: Child[] = []
  let portChild: PortChild | null = null
  if (recipe.allocate?.ports?.length) {
    const undo = { start: null, size: PORT_BLOCK_SIZE }
    portChild = (await writeChild(input, { kind: 'ports', name: 'ports', undo })) as PortChild
    children.push(portChild)
  }
  if (recipe.compose) {
    children.push(
      await writeChild(input, {
        kind: 'compose',
        name: changeTreeComposeName(input.tree.id),
        undo: { project: changeTreeComposeName(input.tree.id), files: recipe.compose.files },
      }),
    )
  }
  const databases: Record<string, string> = {}
  for (const [key, allocation] of Object.entries(recipe.allocate?.databases ?? {})) {
    const name = changeTreeDatabaseName(input.tree.id, key)
    databases[key] = name
    children.push(
      await writeChild(input, {
        kind: 'database',
        name,
        undo: {
          engine: allocation.engine,
          name,
          connection: allocation.provision?.connection ?? null,
        },
      }),
    )
  }
  return { children, portChild, databases }
}

function leasePorts(
  input: ChangeTreeProvisionInput,
  recipe: TrackedRecipe,
  portChild: PortChild | null,
): Record<string, number> {
  if (!portChild) return {}
  const started = performance.now()
  const start = input.claimRecipePort({
    block: {
      label: changeTreeToken(input.tree.id),
      probe: input.probe ?? portPassesBindProbe,
      contention: (candidate, reason) =>
        tryWriteContention({
          sessionId: input.ownerSession,
          resourceKind: 'lock',
          resourceKey: `ports:${candidate}`,
          eventKind: 'wait',
          durationMs: 0,
          cause: `change-tree-port-${reason}`,
          runId: input.runId,
        }),
    },
  })
  tryWriteContention({
    sessionId: input.ownerSession,
    resourceKind: 'lock',
    resourceKey: `ports:${start}`,
    eventKind: 'wait',
    durationMs: performance.now() - started,
    cause: 'change-tree-port-block',
    runId: input.runId,
  })
  portChild.undo = { start, size: PORT_BLOCK_SIZE }
  return Object.fromEntries(
    (recipe.allocate?.ports ?? []).map((name, offset) => [name, start + offset]),
  )
}

async function observeChildren(
  input: ChangeTreeProvisionInput,
  children: readonly HostedChild[],
  observed: 'present' | 'absent',
): Promise<void> {
  for (const child of children) {
    await input.service.writeResourceObservation(
      child.id,
      {
        session: input.ownerSession,
        epoch: input.epoch,
        machine: input.tree.machine,
        observed,
        ...(observed === 'absent' ? { desired: 'released' as const } : {}),
        undo: child.undo,
      },
      input.destination,
    )
  }
}

export async function provisionTrackedChangeTree(
  input: ChangeTreeProvisionInput,
): Promise<Worktree> {
  const loaded = input.recipe
    ? { ok: true as const, recipe: input.recipe }
    : loadTrackedRecipe(input.worktree.path, input.tool.recipePath!, input.projectName)
  if (!loaded.ok || !loaded.recipe)
    throw new Error(
      loaded.ok
        ? `tracked recipe ${input.tool.recipePath} has no worktree declaration`
        : loaded.errors.join('; '),
    )
  const recorded = await recordChildren(input, loaded.recipe)
  const ports = leasePorts(input, loaded.recipe, recorded.portChild)
  try {
    const provision = input.provision ?? provisionTrackedRecipeInExistingTree
    const worktree = provision(
      {
        tool: input.tool,
        repoRoot: input.worktree.repoRoot,
        runId: input.runId,
        branch: input.worktree.branch,
        existingBranch: input.worktree.branch,
        name: input.worktree.branch,
        path: input.worktree.path,
        browserHost: recipeBrowserHost(),
        projectName: input.projectName ?? '(unregistered)',
        composeProjectName: changeTreeComposeName(input.tree.id),
        attribute: (worktree) => input.record(worktree),
        verify: () => {},
        remove: () => ({ removed: false, detail: 'change tree teardown owns removal' }),
        removeProvisioned: () => ({ removed: false, detail: 'change tree teardown owns removal' }),
        withPrepareLock: (run) => withWorktreeCreateLock(input.worktree.repoRoot, run),
      },
      undefined,
      undefined,
      changeTreeTrackedAllocator({ ports, databases: recorded.databases }),
    )
    await observeChildren(input, recorded.children, 'present')
    return worktree
  } catch (error) {
    const cleanup = await teardownHostedChangeTreeChildren({
      children: recorded.children,
      projectRoot: input.worktree.repoRoot,
      treeId: input.tree.id,
      observe: (child) => observeChildren(input, [child], 'absent'),
      composeUndo: input.composeUndo,
      databaseUndo: input.databaseUndo,
    })
    if (!cleanup.ok)
      throw new Error(
        `${String((error as Error)?.message ?? error)}; child compensation failed for ${cleanup.child.kind} ${cleanup.child.name ?? '(unnamed)'} at ${cleanup.step}: ${cleanup.detail}`,
      )
    throw new Error(
      `${String((error as Error)?.message ?? error)}; change-tree children were released; retry the change-tree provision through ${PLATFORM_SLUG} change reconcile`,
    )
  }
}
