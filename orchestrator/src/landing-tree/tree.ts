// concern: landing-tree
/** Opens an architect-owned, project-provisioned tree on a finished run branch. */

import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { releaseChangeTreeByPath } from '../close/change-tree-release.ts'
import { closeOutRun } from '../close/close-out.ts'
import { ownedTreeKeepText, terminalRunAt } from '../close/tree-keep.ts'
import { db, nowIso, sessionId, writableDb, writeTransaction } from '../database/db.ts'
import { branchOf, checkedOutWorktree, gitContext } from '../git/git-environment.ts'
import { boundTreeIdentity, selectChangeBinding } from '../lifecycle/change-binding.ts'
import {
  claimChangeTreeAttempt,
  clearChangeTreeAttemptClaim,
} from '../lifecycle/change-tree-attempt-claim.ts'
import { createChangeTreeForRun } from '../lifecycle/change-tree-ports.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import { projectAt, resolvedWorktreeTool, stackAt } from '../project/projects.ts'
import { machineId } from '../record/machine-identity.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'
import { ensureProjectMainStack } from '../resources/main-stack.ts'
import {
  claimRecipePort,
  RECIPE_PORT_BAND,
  recordCreatedWorktreeClaims,
  recordDatabaseClaim,
} from '../resources/resource-claims.ts'
import { assertBranchHasNoAliveOwner } from '../run/branch-owner-guard.ts'
import { readPushedTip, resumeOriginFacts } from '../run/resume-origin.ts'
import { continuationBranchPlan, resumeTreePlan } from '../run/resume-tree.ts'
import { nextRunNumber } from '../run/run-number.ts'
import { prepareResumeBranchIfNeeded } from '../run/run-resume-claim.ts'
import { terminalLifecycleWrite } from '../run/run-terminal-lifecycle-store.ts'
import { isSyntheticLifecycleJob } from '../run/synthetic-lifecycle-job.ts'
import { bindCursorArguments } from '../workflow/workflow-cursor-binding.ts'
import { openCursorWorktrees } from '../workflow/workflow-cursor-worktrees.ts'
import { createWorkerWorktree } from '../worktree/worktree.ts'
import { inspectTreeOwnership } from '../worktree/worktree-attribution.ts'
import type { RecordRecipeResource } from '../worktree/worktree-create.ts'
import { resolveWorktreeLifecycle } from '../worktree/worktree-lifecycle.ts'
import { projectSeedPreflight, validateProjectSeed } from '../worktree/worktree-seed.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import type { LandingTreeRunRow } from './landing-tree.ts'
import {
  LANDING_TREE_AGENT,
  LANDING_TREE_EVIDENCE_EXCLUSION,
  LANDING_TREE_JOB,
  landingTreeCommandBase,
  landingTreeCommandCapability,
  landingTreeExistingCheckoutRefusal,
  landingTreeOpeningRefusal,
} from './landing-tree.ts'
import { adoptCoordinatorRunsForLanding } from './run-adoption.ts'

export function landingTreeSeedRequest(input: {
  requested: string | undefined
  recordedLaunchSeed: string | null
  project: Parameters<typeof projectSeedPreflight>[0]['project']
  tool: Parameters<typeof projectSeedPreflight>[0]['tool']
  baseRef: string | undefined
}): Parameters<typeof projectSeedPreflight>[0] {
  return {
    requested: input.requested,
    inherited: input.recordedLaunchSeed ?? undefined,
    writesRepo: true,
    project: input.project,
    tool: input.tool,
    baseRef: input.baseRef,
  }
}

export function landingTreeSourceRun(runId: string): {
  root: LandingTreeRunRow
  latest: LandingTreeRunRow
} {
  const columns = `record_id,parent_run_record_id,repo,project_record_id,cwd,worktree,branch,
    branch_kept,branch_kept_tip,launch_cwd,launch_key,launch_seed,session_id,job,label,cursor_record_id`
  const selected = db()
    .query(`SELECT ${columns} FROM run WHERE record_id=?`)
    .get(runId) as LandingTreeRunRow | null
  if (!selected) throw new Error(`no run ${runId}; pass an existing writer run id`)
  const rootId = selected.parent_run_record_id ?? selected.record_id
  const root = db()
    .query(`SELECT ${columns} FROM run WHERE record_id=?`)
    .get(rootId) as LandingTreeRunRow
  const latest = db()
    .query(
      `SELECT ${columns} FROM run WHERE record_id=? OR parent_run_record_id=? ORDER BY turn DESC,number DESC LIMIT 1`,
    )
    .get(rootId, rootId) as LandingTreeRunRow
  return { root, latest }
}

export type OpenedLandingTree = { path: string; branch: string; tip: string; warning?: string }

async function terminalOwnerKeepText(
  path: string,
  owner: { recordId: string; job: string },
): Promise<string | null> {
  if (isSyntheticLifecycleJob(owner.job)) return null
  return ownedTreeKeepText(path, owner.recordId, await openCursorWorktrees(), db())
}

/**
 * Refuses a branch whose checkout nothing keeps, naming the verb that releases it. A tree a
 * terminal run owns that a cursor or live run still names is handed back with the holder's
 * own reason and remedy instead, the one answer close-out gives for the same tree.
 */
async function refuseExistingLandingTree(
  projectPath: string,
  branch: string,
  retryCommand: string,
): Promise<{ path: string; warning: string } | null> {
  const path = checkedOutWorktree(projectPath, branch)
  if (!path) return null
  const terminalRun = terminalRunAt(path)
  const keep = terminalRun ? await terminalOwnerKeepText(path, terminalRun) : null
  if (keep) return { path, warning: keep }
  throw new Error(landingTreeExistingCheckoutRefusal({ branch, path, terminalRun, retryCommand }))
}

/** Settle a failed landing-tree row even when its project remover already removed the directory. */
export async function releaseFailedLandingTree(
  runId: string,
  treeCreated = true,
): Promise<string[]> {
  if (!treeCreated) return []
  const recorded = db().query('SELECT worktree FROM run WHERE record_id=?').get(runId) as {
    worktree: string | null
  }
  if (!recorded.worktree) return []
  const cleanup = await closeOutRun(runId, {
    intent: 'failed-provision',
    releaseChangeTree: releaseChangeTreeByPath,
  })
  if (!['released', 'absent'].includes(cleanup.outcome)) {
    throw new Error(`landing tree cleanup ${cleanup.outcome}: ${cleanup.detail}`)
  }
  return cleanup.clearedCursorClaims ?? []
}

function recordLandingTreeFailure(recordId: string, startedAt: string, error: unknown): void {
  const detail = String((error as Error)?.message ?? error)
  writeTransaction(() => {
    const lifecycle = terminalLifecycleWrite(db(), recordId, 'failed', detail, null)
    db()
      .query(
        'UPDATE run SET status=?,failure_kind=?,own_failure_kind=?,error=?,latency_ms=?,exit_code=1 WHERE record_id=?',
      )
      .run(
        lifecycle.status,
        lifecycle.failureKind,
        lifecycle.failureKind,
        lifecycle.error,
        Math.max(0, Date.now() - Date.parse(startedAt)),
        recordId,
      )
  })
}

async function resolveLandingTarget(
  runId: string,
  root: LandingTreeRunRow,
  latest: LandingTreeRunRow,
  retryCommand: string,
) {
  const project = projectAt(latest.cwd ?? root.launch_cwd ?? '')
  if (!project) {
    throw new Error(
      `run ${runId} has no registered project checkout; repair its project registration before opening the tree`,
    )
  }
  const latestBranchTip = latest.branch
    ? gitContext(project.path, 'rev-parse', '--verify', `refs/heads/${latest.branch}^{commit}`)
    : null
  const branchPlan = continuationBranchPlan({
    latestBranch: latest.branch,
    latestBranchTip,
    rootBranch: root.branch_kept,
  })
  const branch = branchPlan.branch
  const missingBranch = landingTreeOpeningRefusal({ branch })
  if (missingBranch) throw new Error(`run ${runId}: ${missingBranch}`)
  if (!branch) throw new Error(`run ${runId}: conversation branch resolution failed`)
  const liveTip =
    branch === latest.branch
      ? latestBranchTip
      : gitContext(project.path, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`)
  const tool = resolvedWorktreeTool(project)
  const templateBase = landingTemplateBase(project, tool)
  const tips = {
    branchTip: liveTip,
    retainedTip: gitContext(
      project.path,
      'rev-parse',
      '--verify',
      `refs/orch/retained/${root.record_id}^{commit}`,
    ),
    recordedTip: root.branch_kept_tip,
  }
  const pushed = checkedOutWorktree(project.path, branch)
    ? { source: 'absent' as const, tip: null }
    : await readPushedTip(project.path, branch)
  const plan = resumeTreePlan({
    rootId: root.record_id,
    branch,
    recordedTreeMatches: false,
    commandTemplate: false,
    retryCommand,
    ...tips,
    ...resumeOriginFacts(project.path, tips, pushed),
  })
  if (plan.action === 'refuse') {
    if (plan.notice) console.error(plan.notice)
    if (plan.reason) throw new Error(plan.reason)
  }
  if (
    plan.action === 'refuse' ||
    plan.action === 'attach-recorded' ||
    plan.action === 'attach-cursor-tree'
  ) {
    throw new Error(
      `run ${runId} branch ${branch} has no recoverable tip; restore refs/heads/${branch} or refs/orch/retained/${root.record_id}, then retry`,
    )
  }
  return { project, branch, plan, tool, templateBase }
}

async function finishLandingTreeOpen(
  root: LandingTreeRunRow,
  cursorRecordId: string | null,
  worktree: string,
  database: Database,
  recordId: string,
  startedAt: string,
  changeId?: string | null,
): Promise<string | undefined> {
  adoptCoordinatorRunsForLanding(root, database)
  writeTransaction(() => {
    const lifecycle = terminalLifecycleWrite(database, recordId, 'ok', null, null)
    database
      .query(
        'UPDATE run SET status=?,failure_kind=?,own_failure_kind=?,error=?,latency_ms=?,exit_code=0 WHERE record_id=?',
      )
      .run(
        lifecycle.status,
        lifecycle.failureKind,
        lifecycle.failureKind,
        lifecycle.error,
        Math.max(0, Date.now() - Date.parse(startedAt)),
        recordId,
      )
  }, database)
  if (!cursorRecordId) return undefined
  return landingTreeCursorBindingWarning(
    cursorRecordId,
    worktree,
    database,
    bindCursorArguments,
    changeId,
  )
}

export async function landingTreeCursorBindingWarning(
  cursorRecordId: string,
  worktree: string,
  database: Database,
  bind: typeof bindCursorArguments = bindCursorArguments,
  changeId?: string | null,
): Promise<string | undefined> {
  try {
    const result = await bind({ cursorRecordId, worktree, change: changeId }, database)
    return result.action === 'refused' ? result.warning : undefined
  } catch (error) {
    return `workflow cursor ${cursorRecordId} argument binding failed: ${String((error as Error)?.message ?? error)}`
  }
}

async function finishCreatedLandingTree(input: {
  created: Worktree
  branch: string
  tip: string
  runRecordId: string
  projectPath: string
  cursorRecordId: string | null
  root: LandingTreeRunRow
  database: Database
  startedAt: string
  changeId?: string | null
  treeCreated: boolean
}): Promise<OpenedLandingTree> {
  const actualBranch = branchOf(input.created.path)
  const actualTip = gitContext(input.created.path, 'rev-parse', '--verify', 'HEAD^{commit}')
  const recorded = db()
    .query('SELECT worktree,branch,base_commit,minted_branch FROM run WHERE record_id=?')
    .get(input.runRecordId) as {
    worktree: string | null
    branch: string | null
    base_commit: string | null
    minted_branch: string | null
  }
  if (
    actualBranch !== input.branch ||
    actualTip !== input.tip ||
    recorded.worktree !== input.created.path ||
    recorded.branch !== input.branch ||
    recorded.base_commit !== input.tip ||
    recorded.minted_branch !== null ||
    (input.treeCreated &&
      inspectTreeOwnership(input.created.path, input.projectPath, [input.runRecordId]) !== 'owned')
  ) {
    throw new Error(
      `landing tree postcondition failed: expected ${input.branch} at ${input.tip} with run ${input.runRecordId} ownership`,
    )
  }
  const warning = await finishLandingTreeOpen(
    input.root,
    input.cursorRecordId,
    input.created.path,
    input.database,
    input.runRecordId,
    input.startedAt,
    input.changeId,
  )
  return { path: input.created.path, branch: input.branch, tip: input.tip, warning }
}

type ChangeOwnedLandingInput = {
  effectiveSeed: string | undefined
  project: Awaited<ReturnType<typeof resolveLandingTarget>>['project']
  plan: Awaited<ReturnType<typeof resolveLandingTarget>>['plan']
  tool: ReturnType<typeof resolvedWorktreeTool>
  runRecordId: string
  record: (created: Worktree) => void
  recordRecipeResource: RecordRecipeResource
  claimRecipeServePort: () => number
}

async function selectLandingChange(input: {
  projectPath: string
  branchTemplate?: string
  projectId: string
  taskKey: string
  branch: string
  service: ReturnType<typeof lifecycleService>
  ownerSession: string
  ownerMachine: string
  destination: { destinationSpaceId: string }
}) {
  const { service, destination, ownerSession, ownerMachine } = input
  const projectTree = { path: input.projectPath, branchTemplate: input.branchTemplate }
  let boundBranch: string | null = null
  const change = await service.openOrReuse(
    {
      projectId: input.projectId,
      taskKey: input.taskKey,
      mode: 'default',
      session: ownerSession,
      machine: ownerMachine,
      ttlSeconds: 900,
    },
    destination,
    (changes, recordedBranches) => {
      const binding = selectChangeBinding(
        changes,
        projectTree,
        recordedBranches,
        { kind: 'existing', branch: input.branch },
        () => true,
      )
      boundBranch = binding.branch
      return binding.change
    },
  )
  const identity = boundTreeIdentity(change, projectTree, boundBranch)
  return { change, identity }
}

async function createChangeOwnedLandingTree(
  input: {
    root: LandingTreeRunRow
    branch: string
    retryCommand: string
  } & ChangeOwnedLandingInput,
): Promise<{
  created: Worktree
  changeId: string
  treeCreated: boolean
  clearClaim: () => Promise<void>
}> {
  if (!input.root.launch_key)
    throw new Error('change-owned landing tree creation requires the source task key')
  const ownerSession = sessionId()
  if (!ownerSession)
    throw new Error('change-owned landing tree creation requires an active session identity')
  const ownerMachine = machineId()
  const hosted = recordApiClient()
  const destination = {
    destinationSpaceId: await requireProjectRecordDestination(
      input.project.name,
      input.project.settings,
      hosted,
    ),
  }
  const service = lifecycleService(hosted)
  const { change, identity } = await selectLandingChange({
    projectPath: input.project.path,
    branchTemplate: input.tool?.branch,
    projectId: input.project.recordId,
    taskKey: input.root.launch_key,
    branch: input.branch,
    service,
    destination,
    ownerSession,
    ownerMachine,
  })
  const state = { worktree: null as Worktree | null }
  withWorktreeCreateLock(input.project.path, () =>
    prepareResumeBranchIfNeeded(input.project.path, input.plan),
  )
  let treeCreated = false
  try {
    const result = await claimChangeTreeAttempt({
      service,
      changeId: change.id,
      holderId: input.runRecordId,
      fresh: false,
      machine: ownerMachine,
      destination,
      createTree: async (claim) => {
        const tree = await createChangeTreeForRun({
          claim,
          existingBranch: true,
          ownerMachine,

          seed: input.effectiveSeed,
          startMainStack: () => {
            ensureProjectMainStack(input.project, 'worktree-create')
          },
          projectName: input.project.name,
          repoRoot: input.project.path,
          runId: input.runRecordId,
          tool: input.tool,
          change,
          ownerSession,
          destination,
          service,
          identity,
          state,
          resolveBase: async () => ({ base: input.plan.tip }),
          fallbackBase: () => input.plan.tip,
          record: input.record,
          recordRecipeResource: input.recordRecipeResource,
          claimRecipePort: input.claimRecipeServePort,
        })
        treeCreated = tree.treeCreated
        return tree
      },
    })
    treeCreated = result.treeCreated
    if (!state.worktree) throw new Error('change-owned landing tree was not provisioned')
    return {
      created: state.worktree,
      changeId: change.id,
      treeCreated,
      clearClaim: clearChangeTreeAttemptClaim({
        service,
        resourceId: result.id,
        holderId: input.runRecordId,
        machine: ownerMachine,
        destination,
      }),
    }
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    if (!('treeCreated' in failure)) Object.assign(failure, { treeCreated })
    throw failure
  }
}

function startLandingTreeRun(input: {
  runId: string
  root: LandingTreeRunRow
  project: Awaited<ReturnType<typeof resolveLandingTarget>>['project']
  branch: string
  plan: Awaited<ReturnType<typeof resolveLandingTarget>>['plan']
  templateBase: string | undefined
  effectiveSeed: string | undefined
}) {
  if (input.plan.notice) console.error(input.plan.notice)
  const database = writableDb()
  const startedAt = nowIso()
  const prompt = `landing tree for run ${input.runId}`
  const inserted = db()
    .query(
      `INSERT INTO run (record_id,number,started_at,agent,job,repo,project_record_id,cwd,prompt_sha,prompt_bytes,prompt_head,status,
        session_id,launch_cwd,launch_key,launch_base,launch_seed,stack,evidence_excluded,pid)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,'running',?,?,?,?,?,?,?,?) RETURNING record_id`,
    )
    .get(
      newRecordId(),
      nextRunNumber(db()),
      startedAt,
      LANDING_TREE_AGENT,
      LANDING_TREE_JOB,
      input.project.name,
      input.project.recordId,
      input.project.path,
      createHash('sha256').update(prompt).digest('hex').slice(0, 16),
      Buffer.byteLength(prompt),
      prompt,
      sessionId(),
      input.project.path,
      input.root.launch_key,
      input.templateBase ?? input.plan.tip,
      input.effectiveSeed ?? null,
      stackAt(input.project.path),
      LANDING_TREE_EVIDENCE_EXCLUSION,
      process.pid,
    ) as { record_id: string }
  const record = (created: Worktree) =>
    writeTransaction(() => {
      db()
        .query(
          `UPDATE run SET cwd=?,worktree=?,branch=?,minted_branch=NULL,base_commit=?,worktree_source=?,
                  resource_teardown=CASE WHEN ?='recipe' THEN 'pending' ELSE resource_teardown END
           WHERE record_id=?`,
        )
        .run(
          created.path,
          created.path,
          input.branch,
          input.plan.tip,
          created.source ?? null,
          created.source ?? null,
          inserted.record_id,
        )
      recordCreatedWorktreeClaims(db(), {
        rootRunId: inserted.record_id,
        runId: inserted.record_id,
        projectId: input.project.recordId,
        owned: true,
        path: created.path,
        head: input.plan.tip,
        mintedBranch: null,
        label: String(inserted.record_id),
        claimedAt: nowIso(),
      })
    })
  const recordRecipeResource: RecordRecipeResource = (resource) =>
    writeTransaction(() =>
      recordDatabaseClaim(db(), {
        rootRunId: inserted.record_id,
        runId: inserted.record_id,
        projectId: input.project.recordId,
        claimedAt: nowIso(),
        provider: resource.provider,
        name: resource.name,
      }),
    )
  const claimRecipeServePort = () =>
    writeTransaction(() =>
      claimRecipePort(db(), {
        rootRunId: inserted.record_id,
        runId: inserted.record_id,
        projectId: input.project.recordId,
        claimedAt: nowIso(),
        band: RECIPE_PORT_BAND,
      }),
    )
  return { database, startedAt, inserted, record, recordRecipeResource, claimRecipeServePort }
}

function createLegacyLandingTree(
  input: ChangeOwnedLandingInput & {
    root: LandingTreeRunRow
    branch: string
    retryCommand: string
    templateBase: string | undefined
  },
): Worktree {
  return withWorktreeCreateLock(input.project.path, () => {
    assertBranchHasNoAliveOwner({
      branch: input.branch,
      conversationRootId: null,
      projectId: input.project.recordId,
      retryCommand: input.retryCommand,
    })
    prepareResumeBranchIfNeeded(input.project.path, input.plan)
    return createWorkerWorktree({
      tool: input.tool,
      cwd: input.project.path,
      mainProjectPath: input.project.path,
      runId: input.runRecordId,
      writes: true,
      readOnlyBase: input.plan.tip,
      seed: input.effectiveSeed,
      key: input.root.launch_key ?? undefined,
      baseRef: input.plan.tip,
      record: input.record,
      detached: false,
      existingBranch: input.branch,
      existingBranchTip: input.plan.tip,
      recordRecipeResource: input.recordRecipeResource,
      claimRecipePort: input.claimRecipeServePort,
      templateBaseRef: input.templateBase,
      mainStackConsumers: input.project.settings.mainStack?.consumers,
      mainStackRequiredServices: input.project.settings.mainStack?.requiredServices,
      mainStackProject: { recordId: input.project.recordId, name: input.project.name },
    })
  })
}

function landingTemplateBase(
  project: Awaited<ReturnType<typeof resolveLandingTarget>>['project'],
  tool: ReturnType<typeof resolvedWorktreeTool>,
): string | undefined {
  if (resolveWorktreeLifecycle(tool).form !== 'command-templates') return undefined
  const capability = landingTreeCommandCapability(tool!.create!)
  if (!capability.allowed) throw new Error(`${project.name}: ${capability.reason}`)
  return landingTreeCommandBase(project.settings.trunk)
}

function failedChangeTreeWasCreated(error: unknown, fallback: boolean): boolean {
  return typeof error === 'object' &&
    error !== null &&
    'treeCreated' in error &&
    typeof error.treeCreated === 'boolean'
    ? error.treeCreated
    : fallback
}

export async function releaseFailedLandingTreeAfterError(
  runId: string,
  treeCreated: boolean,
  error: unknown,
  release: typeof releaseFailedLandingTree = releaseFailedLandingTree,
) {
  try {
    if (error instanceof Error && 'preserveTree' in error && error.preserveTree === true) return
    await release(runId, failedChangeTreeWasCreated(error, treeCreated))
  } catch (cleanupError) {
    throw new Error(
      `${String((error as Error)?.message ?? error)}; ${String((cleanupError as Error)?.message ?? cleanupError)}`,
    )
  }
}

async function settleLandingOpenFailure(
  runId: string,
  startedAt: string,
  error: unknown,
  treeCreated: boolean,
  adoptedClaim: (() => Promise<void>) | undefined,
) {
  recordLandingTreeFailure(runId, startedAt, error)
  if (adoptedClaim) await adoptedClaim()
  else await releaseFailedLandingTreeAfterError(runId, treeCreated, error)
}

function resolveLandingSeed(
  input: Parameters<typeof landingTreeSeedRequest>[0] & {
    project: Awaited<ReturnType<typeof resolveLandingTarget>>['project']
  },
) {
  const decision = projectSeedPreflight(landingTreeSeedRequest(input))
  if (decision.refusal) throw new Error(`project ${input.project.name}: ${decision.refusal}`)
  validateProjectSeed(input.project, decision.seed)
  return decision.seed
}

export async function openLandingTree(runId: string, seed?: string): Promise<OpenedLandingTree> {
  const retryCommand = `${PLATFORM_SLUG} tree open ${runId}${seed ? ` --seed ${seed}` : ''}`
  const { root, latest } = landingTreeSourceRun(runId),
    { project, branch, plan, tool, templateBase } = await resolveLandingTarget(
      runId,
      root,
      latest,
      retryCommand,
    )
  const effectiveSeed = resolveLandingSeed({
    requested: seed,
    recordedLaunchSeed: root.launch_seed,
    project,
    tool,
    baseRef: plan.tip,
  })
  if (!project.settings.worktree?.create_through_change) {
    assertBranchHasNoAliveOwner({
      branch,
      conversationRootId: null,
      projectId: project.recordId,
      retryCommand,
    })
    const existing = await refuseExistingLandingTree(project.path, branch, retryCommand)
    if (existing) return { path: existing.path, branch, tip: plan.tip, warning: existing.warning }
  }
  const { database, startedAt, inserted, record, recordRecipeResource, claimRecipeServePort } =
    startLandingTreeRun({
      runId,
      root,
      project,
      branch,
      plan,
      templateBase,
      effectiveSeed,
    })
  let treeCreated = !project.settings.worktree?.create_through_change
  let adoptedClaim: (() => Promise<void>) | undefined
  try {
    const result = project.settings.worktree?.create_through_change
      ? await createChangeOwnedLandingTree({
          effectiveSeed,
          root,
          project,
          branch,
          plan,
          tool,
          retryCommand,
          runRecordId: inserted.record_id,
          record,
          recordRecipeResource,
          claimRecipeServePort,
        })
      : {
          created: createLegacyLandingTree({
            root,
            project,
            branch,
            plan,
            tool,
            retryCommand,
            runRecordId: inserted.record_id,
            record,
            recordRecipeResource,
            claimRecipeServePort,
            effectiveSeed,
            templateBase,
          }),
          changeId: null,
        }
    if ('treeCreated' in result) {
      treeCreated = result.treeCreated
      if (!treeCreated) adoptedClaim = result.clearClaim
    }
    return await finishCreatedLandingTree({
      created: result.created,
      branch,
      tip: plan.tip,
      runRecordId: inserted.record_id,
      projectPath: project.path,
      cursorRecordId: latest.cursor_record_id,
      root,
      database,
      startedAt,
      changeId: result.changeId,
      treeCreated,
    })
  } catch (error) {
    await settleLandingOpenFailure(inserted.record_id, startedAt, error, treeCreated, adoptedClaim)
    throw error
  }
}
