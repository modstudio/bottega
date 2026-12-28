// concern: lifecycle change tree creation ports
/** Binds change tree creation to the hosted record, narrow git lock, and provisioning. */

import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import { tryWriteContention } from '../database/db.ts'
import { worktreeListPorcelainZ } from '../git/git-environment.ts'
import { sampleHostLoad } from '../host-load-sample.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import type { ResolvedWorktreeTool } from '../project/projects.ts'
import { loadRecipeAtBase } from '../recipe/recipe-loader.ts'
import { recordedWriterProvisions } from '../recipe/recipe-snapshot.ts'
import { trackedWorktreeAddOptions } from '../recipe/tracked-worktree-add.ts'
import { finishProvisioningMeasurement } from '../worktree/provisioning-measurement.ts'
import {
  addChangeWorktreeUnlocked,
  type ClaimRecipePort,
  provisionChangeWorktree,
  type RecordRecipeResource,
  type RecordWorktree,
  relockChangeWorktreeUnlocked,
} from '../worktree/worktree-create.ts'
import { observedChangeWorktree } from '../worktree/worktree-inventory.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import type { ChangeTreeCreatePorts } from './change-tree-create.ts'
import { provisionTrackedChangeTree } from './change-tree-provision.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import type { ChangeTreeIdentity } from './tree-identity.ts'

export type ChangeTreeWorktreeState = { worktree: Worktree | null }

function startProvisioningMeasurement(
  runId: string,
  state: ChangeTreeWorktreeState,
): ReturnType<ChangeTreeCreatePorts['startProvisioningMeasurement']> {
  const started = performance.now()
  const hostLoad = sampleHostLoad()
  return (outcome) =>
    finishProvisioningMeasurement({
      runId,
      kind: 'writer',
      outcome,
      started,
      hostLoad,
      tree: state.worktree?.path ?? null,
      provisions: recordedWriterProvisions(runId),
    })
}

/** Describes a tree this attempt found in place rather than added. */
function adoptedWorktree(identity: ChangeTreeIdentity, base: string, repoRoot: string): Worktree {
  return {
    path: identity.path,
    branch: identity.branch,
    base,
    repoRoot,
    source: 'recipe',
    mintedBranch: null,
  }
}

export function changeTreeCreatePorts(input: {
  seed: string | undefined
  startMainStack: () => void
  projectName: string
  repoRoot: string
  runId: string
  tool: ResolvedWorktreeTool | null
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
    startProvisioningMeasurement: () => startProvisioningMeasurement(input.runId, input.state),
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
      const relativePaths = input.tool?.recipePath
        ? trackedWorktreeAddOptions(
            loadRecipeAtBase({
              recipePath: input.tool.recipePath,
              recipeInferred: input.tool.recipeInferred,
              repoRoot: input.repoRoot,
              baseRef: existingBranch ? identity.branch : base,
              projectName: input.projectName,
            }).recipe,
          ).relativePaths
        : undefined
      input.state.worktree = addChangeWorktreeUnlocked({
        repoRoot: input.repoRoot,
        identity,
        base,
        existingBranch,
        relativePaths,
      })
    },
    relock: (identity) => relockChangeWorktreeUnlocked({ repoRoot: input.repoRoot, identity }),
    provision: async (treeResource) => {
      input.startMainStack()
      const worktree =
        input.state.worktree ??
        adoptedWorktree(input.identity, input.fallbackBase(), input.repoRoot)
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
      input.state.worktree = await provisionTrackedChangeTree({
        seed: input.seed,
        key: input.change.taskKey,
        worktree,
        tree: treeResource,
        tool: input.tool,
        projectName: input.projectName,
        runId: input.runId,
        changeId: change.id,
        epoch: change.epoch,
        ownerSession: input.ownerSession,
        destination,
        service,
        record: input.record,
        recordRecipeResource: input.recordRecipeResource,
        claimRecipePort: input.claimRecipePort,
      })
    },
    sleep: (ms) => Bun.sleep(ms),
  }
}
