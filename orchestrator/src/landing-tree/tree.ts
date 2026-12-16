// concern: landing-tree
/** Opens an architect-owned, project-provisioned tree on a finished run branch. */

import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { closeOutRun } from '../close/close-out.ts'
import {
  db,
  nowIso,
  sessionId,
  tryWriteContention,
  writableDb,
  writeTransaction,
} from '../database/db.ts'
import {
  branchOf,
  checkedOutWorktree,
  gitContext,
  worktreeListPorcelainZ,
} from '../git/git-environment.ts'
import { createChangeTree } from '../lifecycle/change-tree-create.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { treeIdentity } from '../lifecycle/tree-identity.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import { projectAt, resolvedWorktreeTool, stackAt } from '../project/projects.ts'
import { machineId } from '../record/machine-identity.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'
import {
  claimRecipePort,
  RECIPE_PORT_BAND,
  recordCreatedWorktreeClaims,
  recordDatabaseClaim,
} from '../resources/resource-claims.ts'
import { worktreePathSpellings } from '../resources/resource-ownership.ts'
import { assertBranchHasNoAliveOwner } from '../run/branch-owner-guard.ts'
import { continuationBranchPlan, resumeTreePlan } from '../run/resume-tree.ts'
import { nextRunNumber } from '../run/run-number.ts'
import { prepareResumeBranchIfNeeded } from '../run/run-resume-claim.ts'
import { TERMINAL_RUN_STATUS_SET } from '../run/run-status.ts'
import { terminalLifecycleWrite } from '../run/run-terminal-lifecycle-store.ts'
import { bindCursorArguments } from '../workflow/workflow-cursor-binding.ts'
import { createWorkerWorktree } from '../worktree/worktree.ts'
import { inspectTreeOwnership } from '../worktree/worktree-attribution.ts'
import type { RecordRecipeResource } from '../worktree/worktree-create.ts'
import {
  addChangeWorktreeUnlocked,
  observedChangeWorktree,
  provisionChangeWorktree,
  relockChangeWorktreeUnlocked,
} from '../worktree/worktree-create.ts'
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

function terminalRunAt(path: string): { recordId: string; job: string } | null {
  const spellings = worktreePathSpellings(db(), path)
  if (spellings.length === 0) return null
  const rows = db()
    .query(
      `SELECT owner.record_id recordId,owner.job,owner.status status FROM run owner
       JOIN run root ON root.record_id=COALESCE(owner.parent_run_record_id,owner.record_id)
       WHERE owner.worktree IN (${spellings.map(() => '?').join(',')}) ORDER BY owner.number DESC`,
    )
    .all(...spellings) as { recordId: string; job: string; status: string }[]
  return rows.find(({ status }) => TERMINAL_RUN_STATUS_SET.has(status)) ?? null
}

function refuseExistingLandingTree(
  projectPath: string,
  branch: string,
  retryCommand: string,
): void {
  const path = checkedOutWorktree(projectPath, branch)
  if (!path) return
  throw new Error(
    landingTreeExistingCheckoutRefusal({
      branch,
      path,
      terminalRun: terminalRunAt(path),
      retryCommand,
    }),
  )
}

/** Settle a failed landing-tree row even when its project remover already removed the directory. */
export async function releaseFailedLandingTree(runId: string): Promise<string[]> {
  const recorded = db().query('SELECT worktree FROM run WHERE record_id=?').get(runId) as {
    worktree: string | null
  }
  if (!recorded.worktree) return []
  const cleanup = await closeOutRun(runId, { intent: 'failed-provision' })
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

function resolveLandingTarget(runId: string, root: LandingTreeRunRow, latest: LandingTreeRunRow) {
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
  const liveTip = gitContext(project.path, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`)
  const plan = resumeTreePlan({
    rootId: root.record_id,
    branch,
    recordedTreeMatches: false,
    hasCreate: false,
    branchTip: liveTip,
    retainedTip: gitContext(
      project.path,
      'rev-parse',
      '--verify',
      `refs/orch/retained/${root.record_id}^{commit}`,
    ),
    recordedTip: root.branch_kept_tip,
  })
  if (
    plan.action === 'refuse' ||
    plan.action === 'attach-recorded' ||
    plan.action === 'attach-cursor-tree'
  ) {
    throw new Error(
      `run ${runId} branch ${branch} has no recoverable tip; restore refs/heads/${branch} or refs/orch/retained/${root.record_id}, then retry`,
    )
  }
  return { project, branch, plan }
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
    inspectTreeOwnership(input.created.path, input.projectPath, [input.runRecordId]) !== 'owned'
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
  project: ReturnType<typeof resolveLandingTarget>['project']
  plan: ReturnType<typeof resolveLandingTarget>['plan']
  tool: ReturnType<typeof resolvedWorktreeTool>
  runRecordId: string
  record: (created: Worktree) => void
  recordRecipeResource: RecordRecipeResource
  claimRecipeServePort: () => number
}

function changeOwnedLandingPorts(
  input: ChangeOwnedLandingInput & {
    ownerSession: string
    change: Parameters<typeof createChangeTree>[0]['change']
    identity: Parameters<typeof createChangeTree>[0]['identity']
    service: ReturnType<typeof lifecycleService>
    destination: Parameters<ReturnType<typeof lifecycleService>['attempts']>[1]
    state: { opened: Worktree | null }
  },
): Parameters<typeof createChangeTree>[0]['ports'] {
  const { change, identity, service, destination } = input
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
    resolveBase: async () => ({ base: input.plan.tip }),
    inspect: async (path) =>
      observedChangeWorktree(worktreeListPorcelainZ(input.project.path), path),
    withCreateLock: (run) =>
      withWorktreeCreateLock(input.project.path, () => {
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
            runId: input.runRecordId,
          })
        }
      }),
    add: ({ identity: expected, base, existingBranch }) => {
      input.state.opened = addChangeWorktreeUnlocked({
        repoRoot: input.project.path,
        identity: expected,
        base,
        existingBranch,
      })
    },
    relock: (expected) =>
      relockChangeWorktreeUnlocked({ repoRoot: input.project.path, identity: expected }),
    provision: async () => {
      const worktree = input.state.opened ?? {
        path: identity.path,
        branch: identity.branch,
        base: input.plan.tip,
        repoRoot: input.project.path,
        source: 'recipe' as const,
        mintedBranch: null,
      }
      input.state.opened = provisionChangeWorktree({
        worktree,
        tool: input.tool ?? { recipe: {} },
        runId: input.runRecordId,
        changeId: change.id,
        record: input.record,
        recordRecipeResource: input.recordRecipeResource,
        claimRecipePort: input.claimRecipeServePort,
      })
    },
    sleep: (ms) => Bun.sleep(ms),
  }
}

async function createChangeOwnedLandingTree(
  input: {
    root: LandingTreeRunRow
    branch: string
    retryCommand: string
  } & ChangeOwnedLandingInput,
): Promise<{ created: Worktree; changeId: string }> {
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
  const change = await service.openOrReuse(
    {
      projectId: input.project.recordId,
      taskKey: input.root.launch_key,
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
  const state: { opened: Worktree | null } = { opened: null }
  assertBranchHasNoAliveOwner({
    branch: input.branch,
    conversationRootId: null,
    projectId: input.project.recordId,
    retryCommand: input.retryCommand,
  })
  prepareResumeBranchIfNeeded(input.project.path, input.plan)
  await createChangeTree({
    change,
    identity,
    session: ownerSession,
    machine: ownerMachine,
    existingBranch: true,
    ports: changeOwnedLandingPorts({
      ...input,
      ownerSession,
      change,
      identity,
      service,
      destination,
      state,
    }),
  })
  if (!state.opened) throw new Error('change-owned landing tree was not provisioned')
  return { created: state.opened, changeId: change.id }
}

function startLandingTreeRun(input: {
  runId: string
  root: LandingTreeRunRow
  project: ReturnType<typeof resolveLandingTarget>['project']
  branch: string
  plan: ReturnType<typeof resolveLandingTarget>['plan']
  templateBase: string | undefined
  effectiveSeed: string | undefined
}) {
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
    effectiveSeed: string | undefined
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
  project: ReturnType<typeof resolveLandingTarget>['project'],
  tool: ReturnType<typeof resolvedWorktreeTool>,
): string | undefined {
  if (resolveWorktreeLifecycle(tool).form !== 'command-templates') return undefined
  const capability = landingTreeCommandCapability(tool!.create!)
  if (!capability.allowed) throw new Error(`${project.name}: ${capability.reason}`)
  return landingTreeCommandBase(project.settings.trunk)
}

export async function openLandingTree(runId: string, seed?: string): Promise<OpenedLandingTree> {
  const retryCommand = `${PLATFORM_SLUG} tree open ${runId}${seed ? ` --seed ${seed}` : ''}`
  const { root, latest } = landingTreeSourceRun(runId),
    { project, branch, plan } = resolveLandingTarget(runId, root, latest)
  const tool = resolvedWorktreeTool(project)
  const seedDecision = projectSeedPreflight(
    landingTreeSeedRequest({
      requested: seed,
      recordedLaunchSeed: root.launch_seed,
      project,
      tool,
      baseRef: plan.tip,
    }),
  )
  if (seedDecision.refusal) throw new Error(`project ${project.name}: ${seedDecision.refusal}`)
  const effectiveSeed = seedDecision.seed
  validateProjectSeed(project, effectiveSeed)
  const templateBase = landingTemplateBase(project, tool)
  assertBranchHasNoAliveOwner({
    branch,
    conversationRootId: null,
    projectId: project.recordId,
    retryCommand,
  })
  refuseExistingLandingTree(project.path, branch, retryCommand)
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
  try {
    const result = project.settings.worktree?.create_through_change
      ? await createChangeOwnedLandingTree({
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
    })
  } catch (error) {
    recordLandingTreeFailure(inserted.record_id, startedAt, error)
    try {
      await releaseFailedLandingTree(inserted.record_id)
    } catch (cleanupError) {
      throw new Error(
        `${String((error as Error)?.message ?? error)}; ${String((cleanupError as Error)?.message ?? cleanupError)}`,
      )
    }
    throw error
  }
}
