// concern: change-bound run tree claim
/** Creates one writing run tree through its hosted lifecycle change. */

import { existsSync } from 'node:fs'
import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import { observeBranchRef } from '../branch/branch-ref-guard.ts'
import { settleCreateTimeBranchCleanup } from '../branch/create-time-settlement.ts'
import { releaseChangeTreeByPath } from '../close/change-tree-release.ts'
import { db } from '../database/db.ts'
import { namesRecordedRunTree } from '../dispatch/dispatch-preflight.ts'
import { realpathOrSpelled } from '../git/checkout-identity.ts'
import { boundTreeIdentity, selectChangeBinding } from '../lifecycle/change-binding.ts'
import {
  claimChangeTreeAttempt,
  clearChangeTreeAttemptClaim,
} from '../lifecycle/change-tree-attempt-claim.ts'
import { changeTreeBaseDecision, resolveChangeTreeBase } from '../lifecycle/change-tree-base.ts'
import { otherRunSetupUnfinished } from '../lifecycle/change-tree-create.ts'
import { createChangeTreeForRun } from '../lifecycle/change-tree-ports.ts'
import { requireChangeTreeSession } from '../lifecycle/change-tree-session.ts'
import { ProvisionClaimTaken } from '../lifecycle/change-tree-write-fence.ts'
import { finishFlowTreeRename } from '../lifecycle/flow-tree-rename.ts'
import { latestAttemptByStage } from '../lifecycle/lifecycle-next.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import type { admitTreeCreation } from '../lifecycle/tree-creation-admission.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import type { Project, WorktreeTool } from '../project/projects.ts'
import { machineId } from '../record/machine-identity.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'
import { ensureProjectMainStack } from '../resources/main-stack.ts'
import {
  assertCallerAncestry,
  type CarriedWorkingState,
  carryWorkingState,
  resolveBase,
  shouldAssertCallerAncestry,
} from '../worktree/worktree-caller.ts'
import type {
  ClaimRecipePort,
  RecordRecipeResource,
  RecordWorktree,
} from '../worktree/worktree-create.ts'
import { removeFor } from '../worktree/worktree-remove.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import { ClaimedTreeCleanup, restoreResumeIfNeeded } from './run-resume-claim.ts'
import type { RunResumeOptions } from './run-resume-options.ts'

type RunTreeAdmission = Awaited<ReturnType<typeof admitTreeCreation>>

export async function chooseRunTree<T>(
  admission: RunTreeAdmission,
  createChange: (admission: Extract<RunTreeAdmission, { kind: 'change' }>) => Promise<T>,
  createOther: () => T,
): Promise<T> {
  return admission.kind === 'change' ? createChange(admission) : createOther()
}

const firstDefined = (values: readonly (string | undefined)[]): string | undefined =>
  values.find((value) => value !== undefined)

export function changeTreeOptions(
  resume: { baseRef?: string; existingBranch?: string; existingBranchTip?: string },
  review: { commit: string } | null,
  options: { base?: string },
  taskBranch: { branch: string; tip: string } | null,
): { explicitBase?: string; existingBranch: boolean } {
  const explicitBase = firstDefined([
    resume.baseRef,
    resume.existingBranchTip,
    review?.commit,
    options.base,
    taskBranch?.tip,
  ])
  return {
    ...(explicitBase !== undefined ? { explicitBase } : {}),
    existingBranch: firstDefined([resume.existingBranch, taskBranch?.branch]) !== undefined,
  }
}

function shouldAssertClaimedRunTreeAncestry(input: {
  options: { carry?: boolean; cwd?: string; base?: string; resume?: RunResumeOptions }
  resumePlan: RunResumeOptions['treePlan']
  resolvedTaskBranch: unknown
  reviewTarget: unknown
  callerCwd: string
}): boolean {
  return (
    shouldAssertCallerAncestry(Boolean(input.options.carry), Boolean(input.resumePlan)) &&
    !input.resolvedTaskBranch &&
    (!input.reviewTarget || Boolean(input.options.carry)) &&
    !namesRecordedRunTree({
      cwd: input.callerCwd,
      explicitCwd: input.options.cwd !== undefined,
      base: input.options.base,
      resume: input.options.resume,
    })
  )
}

type FinishTreeInput = {
  created: Worktree
  treeCreated: boolean
  resumePlan: RunResumeOptions['treePlan']
  runId: string
  callerCwd: string
  options: { carry?: boolean; cwd?: string; base?: string; resume?: RunResumeOptions }
  resolvedTaskBranch: unknown
  reviewTarget: unknown
}

function evaluateClaimedRunTree(input: FinishTreeInput): {
  worktree: Worktree
  carried: CarriedWorkingState
} {
  const restored = restoreResumeIfNeeded(input.created, input.resumePlan, input.treeCreated)
  const current = db().query('SELECT status FROM run WHERE record_id=?').get(input.runId) as {
    status: string
  }
  if (current.status === 'stopped') {
    if (!input.treeCreated)
      throw new Error(
        `run ${input.runId} was stopped during worktree creation; kept adopted tree ${restored.path}`,
      )
    throw new ClaimedTreeCleanup(
      restored,
      `run ${input.runId} was stopped during worktree creation`,
      'stopped',
    )
  }
  try {
    if (shouldAssertClaimedRunTreeAncestry(input)) assertCallerAncestry(input.callerCwd, restored)
    return {
      worktree: restored,
      carried:
        input.options.carry && !input.resumePlan
          ? carryWorkingState(input.callerCwd, restored)
          : { base: restored.base, tracked: [], untracked: [] },
    }
  } catch (error) {
    if (!input.treeCreated)
      throw new Error(
        `${String((error as Error)?.message ?? error)}; kept adopted tree ${restored.path}`,
        { cause: error },
      )
    throw new ClaimedTreeCleanup(
      restored,
      String((error as Error)?.message ?? error),
      'ancestry',
      error,
    )
  }
}

function clearStoppedTreePointer(runId: string, failure: ClaimedTreeCleanup, removed: boolean) {
  if (failure.ordinal === 'stopped' && removed)
    db().query('UPDATE run SET worktree=NULL WHERE record_id=?').run(runId)
}

export function finishClaimedRunTree(input: FinishTreeInput) {
  try {
    return evaluateClaimedRunTree(input)
  } catch (error) {
    if (!(error instanceof ClaimedTreeCleanup)) throw error
    const tree = error.worktree
    const cleanup = removeFor(tree, tree.repoRoot, false, error.ordinal === 'resume', input.runId)
    if (error.ordinal !== 'resume') settleCreateTimeBranchCleanup(tree, input.runId)
    clearStoppedTreePointer(input.runId, error, cleanup.removed)
    throw error.settled(cleanup.removed, cleanup.detail)
  }
}

export async function finishClaimedChangeRunTree(input: FinishTreeInput, excludedRoot: string) {
  try {
    return evaluateClaimedRunTree(input)
  } catch (error) {
    if (!(error instanceof ClaimedTreeCleanup)) throw error
    const path = error.worktree.path
    const cleanup = await releaseChangeTreeByPath({
      path,
      holderId: input.runId,
      excludedRoot,
      intent: 'failed-provision',
      landingProven: false,
    }).catch((cause: unknown) => {
      throw Object.assign(error.settled(false, String(cause)), { preserveTree: true })
    })
    const report =
      cleanup.result?.reports.find((row) => row.kind === 'released') ?? cleanup.result?.reports[0]
    const removed = cleanup.matched && report?.kind === 'released' && !existsSync(path)
    clearStoppedTreePointer(input.runId, error, removed)
    const detail = [report?.reason, report?.remedy].filter(Boolean).join('; ')
    throw Object.assign(
      error.settled(removed, detail || `change release did not remove ${path}`, true),
      {
        preserveTree: true,
      },
    )
  }
}

function requireExistingChangeBranch(existing: boolean, branch: string | undefined): void {
  if (existing && !branch) throw new Error('change-owned continuation requires its existing branch')
}

type ClaimRunChangeTreeInput = {
  destination?: { destinationSpaceId: string }
  seed: string | undefined
  project: Project
  launchKey: string
  callerCwd: string
  repoRoot: string
  tool: WorktreeTool | null
  explicitBase?: string
  existingBranch: boolean
  branchOwnerCandidate?: string
  runId: string
  conversationRootId: string
  runProjectId: string | null
  prepareBranchChangesRef?: boolean
  prepareBranch(): void
  record: RecordWorktree
  recordRecipeResource: RecordRecipeResource
  claimRecipePort: ClaimRecipePort
}

export async function claimRunChangeTree(input: ClaimRunChangeTreeInput) {
  const hosted = recordApiClient()
  const destination = input.destination ?? {
    destinationSpaceId: await requireProjectRecordDestination(
      input.project.name,
      input.project.settings,
      hosted,
    ),
  }
  const service = lifecycleService(hosted)
  const ownerSession = requireChangeTreeSession('worktree')
  const ownerMachine = machineId()
  requireExistingChangeBranch(input.existingBranch, input.branchOwnerCandidate)
  const excluded = new Set<string>()
  for (let retry = 0; ; retry += 1) {
    try {
      return await claimSelectedRunTree(input, {
        service,
        destination,
        ownerSession,
        ownerMachine,
        excluded,
      })
    } catch (error) {
      if (error instanceof ProvisionClaimTaken && !input.existingBranch && retry < 4) continue
      if (error instanceof Error && !('treeCreated' in error))
        Object.assign(error, { treeCreated: false })
      throw error
    }
  }
}

type RunChangeClaimContext = {
  service: ReturnType<typeof lifecycleService>
  destination: { destinationSpaceId: string }
  ownerSession: string
  ownerMachine: string
  excluded: Set<string>
}

async function selectRunChange(input: ClaimRunChangeTreeInput, context: RunChangeClaimContext) {
  const { service, destination, ownerSession, ownerMachine, excluded } = context
  const projectTree = { path: input.project.path, branchTemplate: input.tool?.branch }
  let boundBranch: string | null = null
  const change = await service.openOrReuse(
    {
      projectId: input.project.recordId,
      taskKey: input.launchKey,
      mode: 'default',
      session: ownerSession,
      machine: ownerMachine,
      ttlSeconds: 900,
      renewOwnedLease: !input.existingBranch,
    },
    destination,
    async (changes, recordedBranches) => {
      const candidates = input.existingBranch
        ? changes
        : await freshCandidates({
            changes,
            service,
            destination,
            projectTree,
            excluded,
            runId: input.runId,
          })
      const binding = selectChangeBinding(
        candidates,
        projectTree,
        recordedBranches,
        input.existingBranch
          ? { kind: 'existing', branch: input.branchOwnerCandidate! }
          : { kind: 'fresh' },
        (branch) => observeBranchRef(input.repoRoot, branch).exactTip !== null,
      )
      boundBranch = binding.branch
      return binding.change
    },
  )
  const renamed = await finishFlowTreeRename({
    change,
    project: input.project,
    service,
    destination,
    database: db(),
  })
  const identity = boundTreeIdentity(change, projectTree, renamed?.branch ?? boundBranch)
  return { change, identity }
}

async function claimSelectedRunTree(
  input: ClaimRunChangeTreeInput,
  context: RunChangeClaimContext,
) {
  return claimBoundRunTree(input, context, await selectRunChange(input, context))
}

export function claimFlowChangeTree(
  input: Omit<ClaimRunChangeTreeInput, 'launchKey'>,
  change: LifecycleChangeRecord,
  target: Pick<RunChangeClaimContext, 'service' | 'destination'>,
) {
  return claimBoundRunTree(
    input,
    {
      ...target,
      ownerSession: requireChangeTreeSession('worktree'),
      ownerMachine: machineId(),
      excluded: new Set<string>(),
    },
    {
      change,
      identity: boundTreeIdentity(
        change,
        { path: input.project.path, branchTemplate: input.tool?.branch },
        null,
      ),
    },
  )
}

async function claimBoundRunTree(
  input: Omit<ClaimRunChangeTreeInput, 'launchKey'>,
  context: RunChangeClaimContext,
  { change, identity }: Awaited<ReturnType<typeof selectRunChange>>,
) {
  const { service, destination, ownerSession, ownerMachine, excluded } = context
  const decision = changeTreeBaseDecision({
    explicitBase: input.explicitBase,
    callerIsRegisteredMain:
      realpathOrSpelled(input.callerCwd) === realpathOrSpelled(input.project.path),
    landingBranch: input.project.settings.trunk ?? 'main',
  })
  const state = { worktree: null as Worktree | null }
  if (input.existingBranch || input.prepareBranchChangesRef)
    withWorktreeCreateLock(input.repoRoot, input.prepareBranch)
  else input.prepareBranch()
  let tree: Awaited<ReturnType<typeof createChangeTreeForRun>>
  try {
    tree = await claimChangeTreeAttempt({
      service,
      changeId: change.id,
      holderId: input.runId,
      fresh: change.taskKey !== null && !input.existingBranch,
      machine: ownerMachine,
      destination,
      createTree: (claim) =>
        createChangeTreeForRun({
          claim,
          existingBranch: input.existingBranch,
          ownerMachine,
          seed: input.seed,
          startMainStack: () => ensureProjectMainStack(input.project, 'worktree-create'),
          projectName: input.project.name,
          repoRoot: input.repoRoot,
          runId: input.runId,
          tool: input.tool,
          change,
          ownerSession,
          destination,
          service,
          identity,
          state,
          resolveBase: () =>
            resolveChangeTreeBase({
              repoRoot: input.repoRoot,
              decision,
              resolve: (ref) => resolveBase(input.repoRoot, ref),
            }),
          fallbackBase: () => resolveBase(identity.path, 'HEAD'),
          record: input.record,
          recordRecipeResource: input.recordRecipeResource,
          claimRecipePort: input.claimRecipePort,
        }),
    })
  } catch (error) {
    if (error instanceof ProvisionClaimTaken) excluded.add(change.id)
    throw error
  }
  if (!state.worktree) throw new Error('change-owned worktree was not provisioned')
  const clearClaim = clearChangeTreeAttemptClaim({
    service,
    destination,
    machine: ownerMachine,
    holderId: input.runId,
    resourceId: tree.id,
  })
  return {
    changeId: change.id,
    worktree: state.worktree,
    treeCreated: tree.treeCreated,
    clearClaim,
  }
}

export async function freshCandidates(input: {
  changes: readonly import('../../../shared/lifecycle-contract.ts').LifecycleChangeRecord[]
  service: ReturnType<typeof lifecycleService>
  destination: { destinationSpaceId: string }
  projectTree: Parameters<typeof boundTreeIdentity>[1]
  excluded: ReadonlySet<string>
  runId: string
}) {
  const candidates = await Promise.all(
    input.changes.map(async (change) => {
      if (
        change.outcome !== null ||
        input.excluded.has(change.id) ||
        existsSync(boundTreeIdentity(change, input.projectTree, null).path)
      )
        return null
      const attempts = await input.service.attempts({ changeId: change.id }, input.destination)
      if (latestAttemptByStage(attempts).get('land')?.status === 'done') return null
      return otherRunSetupUnfinished(attempts, input.runId) ? null : change
    }),
  )
  return candidates.filter((candidate) => candidate !== null)
}
