// concern: provision architect-owned worktrees, including a numbered flow's checkout

import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import { db, nowIso, sessionId, writableDb, writeTransaction } from '../database/db.ts'
import { realpathOrSpelled } from '../git/checkout-identity.ts'
import { HOOK_TREE_AGENT, hookTreeEvidenceDecision } from '../hook-tree/hook-tree.ts'
import { changeTreeBaseDecision, resolveChangeTreeBase } from '../lifecycle/change-tree-base.ts'
import { requireChangeTreeSession } from '../lifecycle/change-tree-session.ts'
import { DEFAULT_TASK_KEY_PATTERN } from '../project/project-settings.ts'
import { projectAt, resolvedWorktreeTool, stackAt } from '../project/projects.ts'
import { recipeClaimRecorders } from '../resources/recipe-claim-recorders.ts'
import { recordCreatedWorktreeClaims } from '../resources/resource-claims.ts'
import { resolveBase } from '../worktree/worktree-caller.ts'
import { resolveWorktreeLifecycle } from '../worktree/worktree-lifecycle.ts'
import { projectSeedPreflight, validateProjectSeed } from '../worktree/worktree-seed.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import { inspectFlowTree, refuseFlowRecipeUsingKey, selectHookFlow } from './flow-tree.ts'
import { claimFlowChangeTree, claimRunChangeTree } from './run-change-tree-claim.ts'
import { acquireRunLease } from './run-lease.ts'
import { nextRunNumber } from './run-number.ts'
import { terminalLifecycleWrite } from './run-terminal-lifecycle-store.ts'
import { HOOK_TREE_JOB } from './synthetic-lifecycle-job.ts'

function validateKey(
  tool: NonNullable<ReturnType<typeof resolvedWorktreeTool>>,
  key?: string,
): void {
  const keyPattern = tool.keyPattern ?? DEFAULT_TASK_KEY_PATTERN
  if (key && !new RegExp(keyPattern).test(key)) {
    throw new Error(`key "${key}" does not match ${keyPattern}`)
  }
}

export function hookTreeSeedRequest(input: {
  requested: string | undefined
  project: Parameters<typeof projectSeedPreflight>[0]['project']
  tool: Parameters<typeof projectSeedPreflight>[0]['tool']
  baseRef: string | undefined
}): Parameters<typeof projectSeedPreflight>[0] {
  return {
    requested: input.requested,
    writesRepo: true,
    project: input.project,
    tool: input.tool,
    baseRef: input.baseRef,
  }
}

function recordHookTreeFailure(recordId: string, startedAt: string, detail: string): void {
  writeTransaction(() => {
    const lifecycle = terminalLifecycleWrite(db(), recordId, 'failed', detail, null)
    db()
      .query(
        `UPDATE run SET status=?,failure_kind=?,own_failure_kind=?,error=?,latency_ms=?,exit_code=1 WHERE record_id=?`,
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

function recordHookTreeSuccess(recordId: string, startedAt: string): void {
  writeTransaction(() => {
    const lifecycle = terminalLifecycleWrite(db(), recordId, 'ok', null, null)
    db()
      .query(
        `UPDATE run SET status=?,failure_kind=?,own_failure_kind=?,error=?,latency_ms=?,exit_code=0 WHERE record_id=?`,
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

type HookTreeOptions = {
  cwd: string
  name: string
  base?: string
  seed?: string
}

function prepareHookTree(input: HookTreeOptions, key?: string) {
  const callerCwd = resolve(input.cwd)
  const project = projectAt(callerCwd)
  if (!project) throw new Error(`${callerCwd} is not inside a registered project`)
  const tool = resolvedWorktreeTool(project)
  if (!tool || resolveWorktreeLifecycle(tool).form !== 'tracked-recipe') {
    throw new Error(
      `project ${project.name} does not use the tracked-recipe worktree lifecycle; no run was created`,
    )
  }
  if (!input.name.trim()) throw new Error('--name must contain text')
  validateKey(tool, key)
  const seedDecision = projectSeedPreflight(
    hookTreeSeedRequest({
      requested: input.seed,
      project,
      tool,
      baseRef: input.base,
    }),
  )
  if (seedDecision.refusal) throw new Error(`project ${project.name}: ${seedDecision.refusal}`)
  validateProjectSeed(project, seedDecision.seed)
  return { callerCwd, project, tool, seed: seedDecision.seed }
}

function startHookTreeRun(
  input: HookTreeOptions,
  { callerCwd, project, seed }: ReturnType<typeof prepareHookTree>,
  key?: string,
) {
  writableDb()
  const startedAt = nowIso()
  const prompt = `hook tree ${input.name}`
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
      HOOK_TREE_AGENT,
      HOOK_TREE_JOB,
      project.name,
      project.recordId,
      project.path,
      createHash('sha256').update(prompt).digest('hex').slice(0, 16),
      Buffer.byteLength(prompt),
      input.name,
      sessionId(),
      callerCwd,
      key ?? null,
      input.base ?? null,
      seed ?? null,
      stackAt(project.path),
      hookTreeEvidenceDecision().evidenceExcluded,
      process.pid,
    ) as { record_id: string }

  const record = (created: Worktree) => {
    writeTransaction(() => {
      const recorded = db()
        .query(
          `UPDATE run SET cwd=?,worktree=?,branch=?,minted_branch=?,base_commit=?,worktree_source=?,
                  resource_teardown=CASE WHEN ?='recipe' THEN 'pending' ELSE resource_teardown END
           WHERE record_id=?`,
        )
        .run(
          created.path,
          created.path,
          created.branch || null,
          created.mintedBranch ?? null,
          created.base,
          created.source ?? null,
          created.source ?? null,
          inserted.record_id,
        )
      if (recorded.changes !== 1)
        throw new Error(`run ${inserted.record_id} could not record its worktree`)
      recordCreatedWorktreeClaims(db(), {
        rootRunId: inserted.record_id,
        runId: inserted.record_id,
        projectId: project.recordId,
        owned: true,
        path: created.path,
        head: created.base,
        mintedBranch: created.mintedBranch ?? null,
        label: String(inserted.record_id),
        claimedAt: nowIso(),
      })
    })
  }

  return { runId: inserted.record_id, startedAt, record }
}

type HookTreeRequest = HookTreeOptions &
  (
    | { key: string }
    | { cursor: number; reportServices?: (line: string) => void; requireAbsent?: true }
  )

export async function createHookTree(input: HookTreeRequest) {
  const key = 'key' in input ? input.key : undefined
  const prepared = prepareHookTree(input, key)
  const session = requireChangeTreeSession('worktree')
  if (!('cursor' in input)) return provisionHookTree(input, prepared, key)
  const { project } = prepared
  const flow = await selectHookFlow(project, input.cursor, session)
  const observed = await inspectFlowTree(flow, project)
  if (input.requireAbsent && observed.recovery)
    throw new Error(
      `flow ${input.cursor} worktree ${observed.path} kept: ${await observed.recovery()}`,
    )
  if (input.requireAbsent && observed.ready && input.base !== undefined)
    throw new Error(
      `flow ${input.cursor} already has a worktree at ${observed.path}; leave out --base`,
    )
  const tree = observed.ready
    ? {
        path: observed.ready.path,
        branch: observed.ready.branch,
        changeId: observed.ready.changeId,
      }
    : await provisionNewHookFlow(input, prepared, flow)
  const { startTreeServicesAtPath } = await import('../lifecycle/tree-service-adapter.ts')
  const services = await startTreeServicesAtPath(tree.path, undefined, {
    session,
    allowNoServices: true,
  })
  input.reportServices?.(
    services.length
      ? `flow ${input.cursor} services: ${services.map(({ name, status }) => `${name} (${status})`).join(', ')}`
      : `flow ${input.cursor}: project ${project.name} declares no services`,
  )
  return tree
}

async function provisionNewHookFlow(
  input: HookTreeOptions,
  prepared: ReturnType<typeof prepareHookTree>,
  flow: Awaited<ReturnType<typeof selectHookFlow>>,
) {
  const { project, tool, callerCwd } = prepared
  const { base } = await resolveChangeTreeBase({
    repoRoot: project.path,
    decision: changeTreeBaseDecision({
      explicitBase: input.base,
      callerIsRegisteredMain: realpathOrSpelled(callerCwd) === realpathOrSpelled(project.path),
      landingBranch: project.settings.trunk ?? 'main',
    }),
    resolve: (ref) => resolveBase(project.path, ref),
  })
  const key = flow.change.taskKey ?? undefined
  if (!key) refuseFlowRecipeUsingKey(project, tool, base)
  return provisionHookTree({ ...input, base }, prepared, key, flow)
}

async function provisionHookTree(
  input: HookTreeOptions,
  prepared: ReturnType<typeof prepareHookTree>,
  key?: string,
  flow?: Awaited<ReturnType<typeof selectHookFlow>>,
) {
  const { project, tool, callerCwd, seed } = prepared
  const { runId, startedAt, record } = startHookTreeRun(input, prepared, key)
  const { recordRecipeResource, claimRecipeServePort } = recipeClaimRecorders({
    rootRunId: runId,
    runId,
    projectId: project.recordId,
  })

  let runLease: ReturnType<typeof acquireRunLease> | null = null
  try {
    runLease = acquireRunLease(runId)
    const request = {
      seed,
      project,
      callerCwd,
      repoRoot: project.path,
      tool,
      ...(input.base !== undefined ? { explicitBase: input.base } : {}),
      existingBranch: false,
      runId,
      conversationRootId: runId,
      runProjectId: project.recordId,
      prepareBranch: () => {},
      record,
      recordRecipeResource,
      claimRecipePort: claimRecipeServePort,
    }
    const { worktree, changeId, clearClaim } = flow
      ? await claimFlowChangeTree(request, flow.change, flow)
      : await claimRunChangeTree({ ...request, launchKey: key! })
    if (flow) await clearClaim()
    recordHookTreeSuccess(runId, startedAt)
    return { path: worktree.path, branch: worktree.branch, changeId }
  } catch (error) {
    recordHookTreeFailure(runId, startedAt, String((error as Error)?.message ?? error))
    throw error
  } finally {
    runLease?.release()
  }
}
