// concern: lifecycle change tree creation ports
/** Binds change tree creation to the hosted record, narrow git lock, and provisioning. */

import { existsSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import type {
  LifecycleChangeRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { observeBranchRef } from '../branch/branch-ref-guard.ts'
import { archiveDirectoryByPath } from '../cleanup/worktree-directory-archive.ts'
import { terminalRunAt, treeHolders } from '../close/tree-keep.ts'
import { db, tryWriteContention } from '../database/db.ts'
import { realpathOrSpelled } from '../git/checkout-identity.ts'
import { git, worktreeListPorcelainZ } from '../git/git-environment.ts'
import { sampleHostLoad } from '../host-load-sample.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import type { ResolvedWorktreeTool } from '../project/projects.ts'
import { loadRecipeAtBase } from '../recipe/recipe-loader.ts'
import { recordedWriterProvisions } from '../recipe/recipe-snapshot.ts'
import { trackedWorktreeAddOptions } from '../recipe/tracked-worktree-add.ts'
import { runsClaimingWorktreePath } from '../resources/resource-claims.ts'
import { HOOK_TREE_JOB, LANDING_TREE_JOB } from '../run/synthetic-lifecycle-job.ts'
import { openCursorWorktrees } from '../workflow/workflow-cursor-worktrees.ts'
import { finishProvisioningMeasurement } from '../worktree/provisioning-measurement.ts'
import {
  addChangeWorktreeUnlocked,
  type ClaimRecipePort,
  provisionChangeWorktree,
  type RecordRecipeResource,
  type RecordWorktree,
  relockChangeWorktreeUnlocked,
} from '../worktree/worktree-create.ts'
import { clearMissingWorktreeRegistration } from '../worktree/worktree-directory-removal.ts'
import { observedChangeWorktree, observedChangeWorktrees } from '../worktree/worktree-inventory.ts'
import { removeBranch } from '../worktree/worktree-remove.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import {
  ambiguousSetupRemedy,
  type ChangeTreeCreatePorts,
  createChangeTree,
} from './change-tree-create.ts'
import { provisionTrackedChangeTree } from './change-tree-provision.ts'
import { removeFailedChangeTree, undoSetup } from './change-tree-undo-ports.ts'
import { provisionWriteFence } from './change-tree-write-fence.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import type { RunTreeHolderFact } from './run-tree-holder.ts'
import { adoptDecision, type ChangeTreeIdentity, ownsChangeTreeLock } from './tree-identity.ts'
import { provisionAttemptAlive } from './tree-liveness.ts'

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

type CreatePortsInput = {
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
}

function addTrackedWorktree(
  input: CreatePortsInput,
  { identity, base, existingBranch }: Parameters<ChangeTreeCreatePorts['add']>[0],
): Worktree {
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
  return addChangeWorktreeUnlocked({
    repoRoot: input.repoRoot,
    identity,
    base,
    existingBranch,
    relativePaths,
  })
}

export function createChangeTreeForRun(
  input: CreatePortsInput & {
    existingBranch: boolean
    ownerMachine: string
    claim(tree: LifecycleResourceRecord): Promise<void>
  },
) {
  return createChangeTree({
    change: input.change,
    identity: input.identity,
    session: input.ownerSession,
    machine: input.ownerMachine,
    existingBranch: input.existingBranch,
    runId: input.runId,
    ports: changeTreeCreatePorts(input),
    claim: input.claim,
  })
}

function withMeasuredCreateLock(input: CreatePortsInput, run: () => void) {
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
  })
}

async function releaseHolders(path: string): Promise<readonly RunTreeHolderFact[]> {
  try {
    return treeHolders(path, null, await openCursorWorktrees())
  } catch (error) {
    return [{ kind: 'unreadable', what: `worktree holders (${String(error)})` }]
  }
}

function acceptsTreeRemove(path: string): boolean {
  const database = db()
  const canonical = realpathOrSpelled(path)
  const recorded = database
    .query<{ job: string; worktree: string }, []>(
      'SELECT job,worktree FROM run WHERE worktree IS NOT NULL',
    )
    .all()
    .filter((row) => realpathOrSpelled(row.worktree) === canonical)
  const owners = recorded.length ? recorded : runsClaimingWorktreePath(database, canonical)
  return owners.some(({ job }) => job === HOOK_TREE_JOB || job === LANDING_TREE_JOB)
}

const releaseFacts = { releaseHolders, acceptsTreeRemove, terminalOwner: terminalRunAt }

export function setupRecoveryRemedy(path: string) {
  return ambiguousSetupRemedy(releaseFacts, path)
}

function setupUndoPort(
  input: CreatePortsInput,
  service: LifecycleService,
  found: () => Worktree,
): ChangeTreeCreatePorts['undo'] {
  return (resource, previous) =>
    undoSetup({
      ...input,
      service,
      resource,
      previous,
      worktree: found(),
      setupRemedy: (path) => ambiguousSetupRemedy(releaseFacts, path),
    })
}

export function archiveLeftover(
  input: { projectName: string; repoRoot: string; runsDirectory?: string },
  path: string,
): string {
  const archived = archiveDirectoryByPath({
    project: input.projectName,
    projectPath: input.repoRoot,
    root: dirname(path),
    path,
    name: basename(path),
    expectedKind: 'unregistered',
    renameOnly: true,
    runsDirectory: input.runsDirectory,
  })
  if (!archived.ok) throw new Error(`could not archive ${path}: ${archived.error}`)
  return archived.destination
}

export function clearChangeTreeRegistration(repoRoot: string, identity: ChangeTreeIdentity): void {
  const failure = clearMissingWorktreeRegistration(repoRoot, identity.path, (record) =>
    ownsChangeTreeLock(identity, record),
  )
  if (failure)
    throw new Error(`could not clear worktree registration for ${identity.path}: ${failure}`)
}

function observeBranch(
  repoRoot: string,
  branch: string,
  inventory = worktreeListPorcelainZ(repoRoot),
) {
  return {
    tip: observeBranchRef(repoRoot, branch).exactTip,
    checkedOut: observedChangeWorktrees(inventory).some((tree) => tree.branch === branch),
  }
}

export function reattachChangeTree(repoRoot: string, identity: ChangeTreeIdentity): void {
  const inventory = worktreeListPorcelainZ(repoRoot)
  const observed = observedChangeWorktree(inventory, identity.path)
  const decision = adoptDecision(
    identity,
    observed,
    observeBranch(repoRoot, identity.branch, inventory),
  )
  if (decision.kind !== 'adopt')
    throw new Error(
      decision.kind === 'unknown' ? decision.reason : `tree ${identity.path} is absent`,
    )
  if (decision.reattach) git(['switch', '--', identity.branch], identity.path)
}

function archiveSetupLeftover(input: CreatePortsInput, path: string): void {
  const destination = archiveLeftover(input, path)
  console.error(`archived leftover worktree ${path} at ${destination}`)
}

export function changeTreeCreatePorts(input: CreatePortsInput): ChangeTreeCreatePorts {
  const { change, destination, repoRoot } = input
  const service = provisionWriteFence({ ...input, session: input.ownerSession })
  const found = () =>
    input.state.worktree ?? adoptedWorktree(input.identity, input.fallbackBase(), repoRoot)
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
    pathExists: existsSync,
    archiveLeftover: (path) => archiveSetupLeftover(input, path),
    clearMissingRegistration: (identity) => clearChangeTreeRegistration(repoRoot, identity),
    readChildren: async (treeId) =>
      (await service.resources({ changeId: change.id }, destination)).filter(
        (resource) => resource.parentId === treeId,
      ),
    ...releaseFacts,
    inspect: async (path) => observedChangeWorktree(worktreeListPorcelainZ(input.repoRoot), path),
    withCreateLock: (run) => withMeasuredCreateLock(input, run),
    add: ({ identity, base, existingBranch }) => {
      input.state.worktree = addTrackedWorktree(input, { identity, base, existingBranch })
    },
    observeBranch: (branch) => observeBranch(repoRoot, branch),
    deleteBranch: (branch, expected) => {
      removeBranch(repoRoot, branch, expected)
    },
    attach: () => {
      const worktree = found()
      input.record(worktree)
      input.state.worktree = worktree
    },
    attemptAlive: provisionAttemptAlive,
    undo: setupUndoPort(input, service, found),
    removeCreated: (identity, base, existingBranch) =>
      removeFailedChangeTree({
        identity,
        repoRoot,
        base,
        existingBranch,
        observed: observedChangeWorktree(worktreeListPorcelainZ(repoRoot), identity.path),
      }),
    reattach: (identity) => reattachChangeTree(repoRoot, identity),
    relock: (identity) => relockChangeWorktreeUnlocked({ repoRoot: input.repoRoot, identity }),
    provision: async (treeResource) => {
      input.startMainStack()
      const worktree = found()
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
        compensate: false,
        key: input.identity.taskKey ?? '',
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
