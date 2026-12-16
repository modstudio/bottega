// concern: change-bound run tree claim
/** Creates one writing run tree through its hosted lifecycle change. */

import { settleCreateTimeBranchCleanup } from '../branch/create-time-settlement.ts'
import { db, sessionId, tryWriteContention } from '../database/db.ts'
import { namesRecordedRunTree } from '../dispatch/dispatch-preflight.ts'
import { realpathOrSpelled } from '../git/checkout-identity.ts'
import { worktreeListPorcelainZ } from '../git/git-environment.ts'
import { changeTreeBaseDecision, resolveChangeTreeBase } from '../lifecycle/change-tree-base.ts'
import { type ChangeTreeCreatePorts, createChangeTree } from '../lifecycle/change-tree-create.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { type ChangeTreeIdentity, treeIdentity } from '../lifecycle/tree-identity.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import type { Project, WorktreeTool } from '../project/projects.ts'
import { machineId } from '../record/machine-identity.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'
import {
  assertCallerAncestry,
  type CarriedWorkingState,
  carryWorkingState,
  resolveBase,
  shouldAssertCallerAncestry,
} from '../worktree/worktree-caller.ts'
import {
  addChangeWorktreeUnlocked,
  type ClaimRecipePort,
  observedChangeWorktree,
  provisionChangeWorktree,
  type RecordRecipeResource,
  type RecordWorktree,
  relockChangeWorktreeUnlocked,
} from '../worktree/worktree-create.ts'
import { removeFor } from '../worktree/worktree-remove.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import { assertBranchHasNoAliveOwner } from './branch-owner-guard.ts'
import { restoreResumeIfNeeded } from './run-resume-claim.ts'
import type { RunResumeOptions } from './run-resume-options.ts'

type ChangeTreeState = { worktree: Worktree | null }

export const changeTreeClaimProject = (
  writesJob: boolean,
  project: Project | null,
): Project | null =>
  writesJob && project?.settings.worktree?.create_through_change ? project : null

export async function chooseRunTree<T>(
  project: Project | null,
  launchKey: string | null,
  createChange: (project: Project, launchKey: string) => Promise<T>,
  createLegacy: () => T,
): Promise<T> {
  if (!project) return createLegacy()
  if (!launchKey) throw new Error('change-owned worktree creation requires a task key')
  return createChange(project, launchKey)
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
    review?.commit,
    options.base,
    resume.existingBranchTip,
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

export function finishClaimedRunTree(input: {
  created: Worktree
  resumePlan: RunResumeOptions['treePlan']
  runId: string
  callerCwd: string
  options: { carry?: boolean; cwd?: string; base?: string; resume?: RunResumeOptions }
  resolvedTaskBranch: unknown
  reviewTarget: unknown
}): { worktree: Worktree; carried: CarriedWorkingState } {
  const restored = restoreResumeIfNeeded(input.created, input.resumePlan, input.runId)
  const current = db().query('SELECT status FROM run WHERE record_id=?').get(input.runId) as {
    status: string
  }
  if (current.status === 'stopped') {
    const cleanup = removeFor(restored, restored.repoRoot, false, false, input.runId)
    settleCreateTimeBranchCleanup(restored, input.runId)
    if (cleanup.removed)
      db().query('UPDATE run SET worktree=NULL WHERE record_id=?').run(input.runId)
    throw new Error(
      `run ${input.runId} was stopped during worktree creation; cleanup: ` +
        `${cleanup.removed ? 'removed' : cleanup.detail}`,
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
    const cleanup = removeFor(restored, restored.repoRoot, false, false, input.runId)
    settleCreateTimeBranchCleanup(restored, input.runId)
    throw new Error(
      `${String((error as Error)?.message ?? error)}\n` +
        `incomplete worktree cleanup: ${cleanup.removed ? 'removed' : cleanup.detail}`,
    )
  }
}

function changeTreePorts(input: {
  repoRoot: string
  runId: string
  tool: WorktreeTool | null
  changeId: string
  epoch: number
  ownerSession: string
  destination: { destinationSpaceId: string }
  service: ReturnType<typeof lifecycleService>
  identity: ChangeTreeIdentity
  decision: ReturnType<typeof changeTreeBaseDecision>
  state: ChangeTreeState
  record: RecordWorktree
  recordRecipeResource: RecordRecipeResource
  claimRecipePort: ClaimRecipePort
}): ChangeTreeCreatePorts {
  return {
    readAttempts: () => input.service.attempts({ changeId: input.changeId }, input.destination),
    writeAttempt: async (attempt) => {
      await input.service.writeAttempt(
        input.changeId,
        { ...attempt, session: input.ownerSession, epoch: input.epoch },
        input.destination,
      )
    },
    recordIntent: (intent) =>
      input.service.writeResourceIntent(input.changeId, intent, input.destination),
    recordObservation: ({ id, ...observation }) =>
      input.service.writeResourceObservation(id, observation, input.destination),
    resolveBase: () =>
      resolveChangeTreeBase({
        repoRoot: input.repoRoot,
        decision: input.decision,
        resolve: (ref) => resolveBase(input.repoRoot, ref),
      }),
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
    provision: async () => {
      const tree = input.state.worktree ?? {
        path: input.identity.path,
        branch: input.identity.branch,
        base: resolveBase(input.identity.path, 'HEAD'),
        repoRoot: input.repoRoot,
        source: 'recipe' as const,
        mintedBranch: null,
      }
      input.state.worktree = provisionChangeWorktree({
        worktree: tree,
        tool: input.tool ?? { recipe: {} },
        runId: input.runId,
        changeId: input.changeId,
        record: input.record,
        recordRecipeResource: input.recordRecipeResource,
        claimRecipePort: input.claimRecipePort,
      })
    },
    sleep: (ms) => Bun.sleep(ms),
  }
}

export async function claimRunChangeTree(input: {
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
  prepareBranch(): void
  record: RecordWorktree
  recordRecipeResource: RecordRecipeResource
  claimRecipePort: ClaimRecipePort
}): Promise<{ changeId: string; worktree: Worktree }> {
  const hosted = recordApiClient()
  const destination = {
    destinationSpaceId: await requireProjectRecordDestination(
      input.project.name,
      input.project.settings,
      hosted,
    ),
  }
  const service = lifecycleService(hosted)
  const ownerSession = sessionId()
  if (!ownerSession)
    throw new Error('change-owned worktree creation requires an active session identity')
  const ownerMachine = machineId()
  const change = await service.openOrReuse(
    {
      projectId: input.project.recordId,
      taskKey: input.launchKey,
      mode: 'default',
      session: ownerSession,
      machine: ownerMachine,
      ttlSeconds: 900,
    },
    destination,
  )
  const identity = treeIdentity(change, {
    path: input.project.path,
    branchTemplate: input.tool?.branch,
  })
  const decision = changeTreeBaseDecision({
    explicitBase: input.explicitBase,
    callerIsRegisteredMain:
      realpathOrSpelled(input.callerCwd) === realpathOrSpelled(input.project.path),
    landingBranch: input.project.settings.trunk ?? 'main',
  })
  const state: ChangeTreeState = { worktree: null }
  assertBranchHasNoAliveOwner({
    branch: input.branchOwnerCandidate,
    conversationRootId: input.conversationRootId,
    projectId: input.runProjectId,
  })
  input.prepareBranch()
  await createChangeTree({
    change,
    identity,
    session: ownerSession,
    machine: ownerMachine,
    existingBranch: input.existingBranch,
    ports: changeTreePorts({
      ...input,
      changeId: change.id,
      epoch: change.epoch,
      ownerSession,
      destination,
      service,
      identity,
      decision,
      state,
    }),
  })
  if (!state.worktree) throw new Error('change-owned worktree was not provisioned')
  return { changeId: change.id, worktree: state.worktree }
}
