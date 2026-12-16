// concern: lifecycle change tree creation ports
/** Binds change tree creation to the hosted record, narrow git lock, and provisioning. */

import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import { tryWriteContention } from '../database/db.ts'
import { worktreeListPorcelainZ } from '../git/git-environment.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import type { WorktreeTool } from '../project/projects.ts'
import { loadTrackedRecipe } from '../recipe/recipe-loader.ts'
import { changeTreeTrackedAllocator } from '../recipe/tracked-recipe.ts'
import { PORT_BLOCK_SIZE } from '../resources/resource-claims.ts'
import {
  addChangeWorktreeUnlocked,
  type ClaimRecipePort,
  observedChangeWorktree,
  provisionChangeWorktree,
  type RecordRecipeResource,
  type RecordWorktree,
  relockChangeWorktreeUnlocked,
} from '../worktree/worktree-create.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import { teardownChangeTreeChildren } from '../worktree/worktree-remove.ts'
import type { ChangeTreeCreatePorts } from './change-tree-create.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import type { ChangeTreeIdentity } from './tree-identity.ts'
import {
  changeTreeComposeName,
  changeTreeDatabaseName,
  changeTreeToken,
} from './change-tree-child-name.ts'
import { portPassesBindProbe } from './port-block-probe.ts'

export type ChangeTreeWorktreeState = { worktree: Worktree | null }

export function changeTreeCreatePorts(input: {
  repoRoot: string
  runId: string
  tool: WorktreeTool | null
  change: LifecycleChangeRecord
  ownerSession: string
  destination: Parameters<LifecycleService['attempts']>[1]
  service: LifecycleService
  identity: ChangeTreeIdentity
  state: ChangeTreeWorktreeState
  resolveBase(): Promise<{ base: string; refreshFailure?: string }>
  fallbackBase(): string
  record: RecordWorktree
  recordRecipeResource: RecordRecipeResource
  claimRecipePort: ClaimRecipePort
}): ChangeTreeCreatePorts {
  const { change, service, destination } = input
  return {
    readAttempts: () => service.attempts({ changeId: change.id }, destination),
    writeAttempt: async (attempt) => {
      await service.writeAttempt(
        change.id,
        { ...attempt, session: input.ownerSession, epoch: change.epoch },
        destination,
      )
    },
    recordIntent: (intent) => service.writeResourceIntent(change.id, intent, destination),
    recordObservation: ({ id, ...observation }) =>
      service.writeResourceObservation(id, observation, destination),
    resolveBase: input.resolveBase,
    inspect: async (path) => observedChangeWorktree(worktreeListPorcelainZ(input.repoRoot), path),
    withCreateLock: (run) =>
      withWorktreeCreateLock(input.repoRoot, () => {
        const started = performance.now()
        try {
          run()
        } finally {
          tryWriteContention({
            sessionId: input.ownerSession,
            resourceKind: 'lock',
            resourceKey: 'create',
            eventKind: 'wait',
            durationMs: performance.now() - started,
            cause: 'change-tree-git-add',
            runId: input.runId,
          })
        }
      }),
    add: ({ identity, base, existingBranch }) => {
      input.state.worktree = addChangeWorktreeUnlocked({
        repoRoot: input.repoRoot,
        identity,
        base,
        existingBranch,
      })
    },
    relock: (identity) => relockChangeWorktreeUnlocked({ repoRoot: input.repoRoot, identity }),
    provision: async (treeResource) => {
      const worktree = input.state.worktree ?? {
        path: input.identity.path,
        branch: input.identity.branch,
        base: input.fallbackBase(),
        repoRoot: input.repoRoot,
        source: 'recipe' as const,
        mintedBranch: null,
      }
      if (!input.tool?.recipePath) {
        input.state.worktree = provisionChangeWorktree({
          worktree,
          tool: input.tool ?? { recipe: {} },
          runId: input.runId,
          changeId: change.id,
          record: input.record,
          recordRecipeResource: input.recordRecipeResource,
          claimRecipePort: input.claimRecipePort,
        })
        return
      }
      const { recipe } = loadTrackedRecipe(worktree.path, input.tool.recipePath)
      const token = changeTreeToken(treeResource.id)
      const children: { id: string; kind: 'ports' | 'compose' | 'database'; undo: unknown }[] = []
      let portChild: { id: string; kind: 'ports'; undo: { start: number | null; size: number } } | null = null
      if (recipe.allocate?.ports?.length) {
        const undo = { start: null, size: PORT_BLOCK_SIZE }
        const child = await service.writeResourceIntent(
          change.id,
          {
            session: input.ownerSession,
            epoch: change.epoch,
            machine: treeResource.machine,
            parentId: treeResource.id,
            name: 'ports',
            kind: 'ports',
            desired: 'present',
            observed: 'unknown',
            undo,
          },
          destination,
        )
        portChild = { id: child.id, kind: 'ports', undo }
        children.push(portChild)
      }
      if (recipe.compose) {
        const undo = {
          project: changeTreeComposeName(treeResource.id),
          files: recipe.compose.files,
        }
        const child = await service.writeResourceIntent(
          change.id,
          {
            session: input.ownerSession,
            epoch: change.epoch,
            machine: treeResource.machine,
            parentId: treeResource.id,
            name: changeTreeComposeName(treeResource.id),
            kind: 'compose',
            desired: 'present',
            observed: 'unknown',
            undo,
          },
          destination,
        )
        children.push({ id: child.id, kind: 'compose', undo })
      }
      const databaseNames: Record<string, string> = {}
      for (const [key, allocation] of Object.entries(recipe.allocate?.databases ?? {})) {
        const name = changeTreeDatabaseName(treeResource.id, key)
        databaseNames[key] = name
        const undo = {
          engine: allocation.engine,
          name,
          connection: allocation.provision?.connection ?? null,
        }
        const child = await service.writeResourceIntent(
          change.id,
          {
            session: input.ownerSession,
            epoch: change.epoch,
            machine: treeResource.machine,
            parentId: treeResource.id,
            name,
            kind: 'database',
            desired: 'present',
            observed: 'unknown',
            undo,
          },
          destination,
        )
        children.push({ id: child.id, kind: 'database', undo })
      }
      const ports: Record<string, number> = {}
      if (portChild) {
        const started = performance.now()
        const start = input.claimRecipePort({
          block: {
            label: token,
            probe: portPassesBindProbe,
            contention: (candidate, reason) =>
              tryWriteContention({
                sessionId: input.ownerSession,
                resourceKind: 'port',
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
          resourceKind: 'port',
          resourceKey: `ports:${start}`,
          eventKind: 'wait',
          durationMs: performance.now() - started,
          cause: 'change-tree-port-block',
          runId: input.runId,
        })
        portChild.undo = { start, size: PORT_BLOCK_SIZE }
        for (const [offset, name] of (recipe.allocate?.ports ?? []).entries())
          ports[name] = start + offset
      }
      try {
        input.state.worktree = provisionChangeWorktree({
          worktree,
          tool: input.tool,
          runId: input.runId,
          changeId: change.id,
          record: input.record,
          recordRecipeResource: input.recordRecipeResource,
          claimRecipePort: input.claimRecipePort,
          trackedAllocator: changeTreeTrackedAllocator({ ports, databases: databaseNames }),
          composeProjectName: changeTreeComposeName(treeResource.id),
        })
      } catch (error) {
        const cleanup = teardownChangeTreeChildren({
          worktree,
          changeId: change.id,
          treeId: treeResource.id,
        })
        if (!cleanup.ok)
          throw new Error(
            `${String((error as Error)?.message ?? error)}; child compensation failed at ${cleanup.step}: ${cleanup.detail}`,
          )
        for (const child of children) {
          await service.writeResourceObservation(
            child.id,
            {
              session: input.ownerSession,
              epoch: change.epoch,
              machine: treeResource.machine,
              observed: 'absent',
              desired: 'released',
              undo: child.undo,
            },
            destination,
          )
        }
        throw error
      }
      for (const child of children) {
        await service.writeResourceObservation(
          child.id,
          {
            session: input.ownerSession,
            epoch: change.epoch,
            machine: treeResource.machine,
            observed: 'present',
            undo: child.undo,
          },
          destination,
        )
      }
    },
    sleep: (ms) => Bun.sleep(ms),
  }
}
