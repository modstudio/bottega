// concern: pull-request-task-cursor-admission
/** Requires harness pull-request work to run on the task cursor named by its branch. */

import type { Database } from 'bun:sqlite'
import { realpathSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type Refusal, refusal, renderRefusal } from '../../../shared/refusal.ts'
import { taskKeyToken } from '../branch/other-branch-state.ts'
import { classifyCaller, resolveCallerIdentity } from '../caller-classification.ts'
import { db } from '../database/db.ts'
import { gitContext, gitToplevel, repoRootOf } from '../git/git-environment.ts'
import type { Project } from '../project/projects.ts'
import { overrideRequestType, passRefusal } from '../refusal-override/refusal-override-pass.ts'
import {
  isPassableRefusalCode,
  overrideRemedy,
} from '../refusal-override/refusal-override-policy.ts'
import { canonMirrorBranchName, isSystemLifecycleJob } from '../run/synthetic-lifecycle-job.ts'
import {
  flowClosedStepsAndArguments,
  openSessionFlowsInMemberSpaces,
} from '../workflow/current-flow.ts'
import { fixesDefect, type WorkFlow } from '../workflow/work-phase.ts'
import {
  classMeasurementExecCwd,
  classMeasurementExecsForSession,
} from '../workflow/workflow-class-measurement-execs.ts'
import { classMeasurementFromClosedSteps } from '../workflow/workflow-class-measurement-trail.ts'
import { closedStepsFromTrail } from '../workflow/workflow-cursor-trail.ts'
import type { StepLandAction } from '../workflow/workflow-step-action.ts'
import { decidePullRequestClassGuard } from './pr-class-guard.ts'
import { refuseWorkerSessionPass } from './worker-session-guard.ts'

type HeldTaskCursor = {
  number: number
  project: string
  workflowSlug: string
  workflowKey: string
  stepSlug: string
  actions: readonly string[]
  flow?: WorkFlow
  closed?: string
  args?: string
  /** The worktree a flow recorded; its saved arguments may be older. */
  worktree?: string
}

export type PullRequestTaskCursorAdmission = { kind: 'allow' } | { kind: 'refuse'; message: string }

type PullRequestTreeFacts = {
  topLevel: string | null
  mainCheckout: string | null
  branch: string | null
}

type ReadPullRequestTree = (cwd: string) => PullRequestTreeFacts

function realpathOrLexical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

const readPullRequestTree: ReadPullRequestTree = (cwd) => ({
  topLevel: gitToplevel(cwd),
  mainCheckout: repoRootOf(cwd),
  branch: gitContext(cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD'),
})

function resolvedClassGuardWorktree(
  recordedWorktree: string | undefined,
  createCwd: string | undefined,
  branch: string,
  readTree: ReadPullRequestTree,
): string | undefined {
  if (recordedWorktree) return realpathOrLexical(recordedWorktree)
  if (!createCwd) return undefined
  const tree = readTree(createCwd)
  if (!tree.topLevel || !tree.mainCheckout || tree.branch !== branch) return undefined
  const topLevel = realpathOrLexical(tree.topLevel)
  return topLevel === realpathOrLexical(tree.mainCheckout) ? undefined : topLevel
}

export function decidePullRequestTaskCursorAdmission(input: {
  command: 'pr create' | 'pr merge'
  project: string
  taskKey: string | null
  harnessSession: string | null
  heldCursors: readonly HeldTaskCursor[]
  systemJob: string | null
  branch: string
  canonMirrorBranch: string | null
}): PullRequestTaskCursorAdmission {
  if (
    isSystemLifecycleJob(input.systemJob) &&
    input.canonMirrorBranch !== null &&
    input.branch === input.canonMirrorBranch
  )
    return { kind: 'allow' }
  if (!input.taskKey || !input.harnessSession) return { kind: 'allow' }
  const matching = input.heldCursors.filter(
    (cursor) => cursor.project === input.project && cursor.workflowKey === input.taskKey,
  )
  if (matching.length) {
    const required: StepLandAction = input.command === 'pr create' ? 'pr-create' : 'pr-merge'
    if (matching.some((cursor) => cursor.actions.includes(required))) return { kind: 'allow' }
    return {
      kind: 'refuse',
      message: renderRefusal(
        refusal(
          'pull-request.cursor-step-mismatch',
          matching
            .map(
              (cursor) =>
                `refusing ${PLATFORM_SLUG} ${input.command}: cursor ${cursor.number} (${cursor.workflowSlug}, ${cursor.workflowKey}) is at step ${cursor.stepSlug}, which does not run ${input.command}`,
            )
            .join('\n'),
          matching.map((cursor) => ({
            kind: 'command' as const,
            argv: [
              PLATFORM_SLUG,
              'workflow',
              'next',
              cursor.workflowSlug,
              '--cursor',
              String(cursor.number),
              '--project',
              cursor.project,
              '--arg',
              `key=${cursor.workflowKey}`,
            ],
          })),
        ),
      ),
    }
  }
  return {
    kind: 'refuse',
    message: renderRefusal(
      refusal(
        'pull-request.cursor-not-held',
        `refusing ${PLATFORM_SLUG} ${input.command} because harness session ${input.harnessSession} does not hold an open workflow cursor for project ${input.project} and task ${input.taskKey}`,
        {
          kind: 'edit',
          text: `run ${PLATFORM_SLUG} workflow compose ship-task --project ${input.project} --arg key=${input.taskKey} --arg branch=<branch> --arg worktree=<worktree>`,
        },
      ),
    ),
  }
}

/** Lets a user override pass one class guard refusal for this change; otherwise throws it with the entry remedy. */
function passClassGuardRefusal(denied: Refusal, branch: string, tip: string | undefined): void {
  const passable = isPassableRefusalCode(denied.code) ? denied.code : undefined
  if (passable && tip && overrideRequestType(passable) !== null) refuseWorkerSessionPass()
  if (passable && tip && passRefusal(passable, { kind: 'pull-request', id: `${branch}@${tip}` }))
    return
  throw new Error(
    renderRefusal({
      ...denied,
      remedies: [...denied.remedies, ...(passable ? [overrideRemedy(passable)] : [])],
    }),
  )
}

function heldCursorWorktree(cursor: HeldTaskCursor): string | undefined {
  if (cursor.worktree) return cursor.worktree
  const args = cursor.args ? (JSON.parse(cursor.args) as Record<string, string>) : {}
  return args.worktree?.trim() || undefined
}

export async function assertPullRequestTaskCursorAdmission(
  input: {
    command: 'pr create' | 'pr merge'
    project: Project
    branch: string
    database?: Database
    env?: Record<string, string | undefined>
    systemJob?: string | null
    body?: string
    cwd?: string
    checkoutRoots: readonly string[]
    tip?: string
  },
  readOpenCursors: (database: Database, session: string) => Promise<HeldTaskCursor[]> = async (
    database,
    session,
  ) =>
    Promise.all(
      (await openSessionFlowsInMemberSpaces(database, session)).map(async (cursor) => {
        if (
          cursor.listed_flow &&
          cursor.pinned_definition_missing &&
          cursor.project === input.project.name &&
          cursor.workflow_key ===
            taskKeyToken(input.branch, input.project.settings.keyPrefixes ?? [])
        )
          throw new Error(
            `flow ${cursor.number} needs workflow ${cursor.workflow_slug} v${cursor.listed_flow.workflow.version}; run ${PLATFORM_SLUG} record sync, then retry`,
          )
        const stage = await flowClosedStepsAndArguments(
          database,
          cursor.record_id,
          cursor.listed_flow,
        )
        return {
          number: cursor.number,
          project: cursor.project,
          workflowSlug: cursor.workflow_slug,
          workflowKey: cursor.workflow_key,
          stepSlug: cursor.step_slug,
          actions: cursor.step_actions,
          flow: cursor.listed_flow,
          closed: stage?.closed,
          args: stage?.args,
          worktree: cursor.listed_flow?.treePaths[0],
        }
      }),
    ),
  readTree: ReadPullRequestTree = readPullRequestTree,
): Promise<string | undefined> {
  const caller = classifyCaller(input.env ?? process.env)
  const identity = caller.kind === 'harness' ? resolveCallerIdentity(caller, null) : null
  const harnessSession = identity?.kind === 'identity' ? identity.session : null
  const taskKey = taskKeyToken(input.branch, input.project.settings.keyPrefixes ?? [])
  const database = input.database ?? db()
  const heldCursors =
    taskKey && harnessSession ? await readOpenCursors(database, harnessSession) : []
  const decision = decidePullRequestTaskCursorAdmission({
    command: input.command,
    project: input.project.name,
    taskKey,
    harnessSession,
    heldCursors,
    systemJob: input.systemJob ?? null,
    branch: input.branch,
    canonMirrorBranch: input.project.settings.canonMirrorKey?.trim()
      ? canonMirrorBranchName(input.project.settings.canonMirrorKey.trim())
      : null,
  })
  if (decision.kind === 'refuse') throw new Error(decision.message)
  if (input.command !== 'pr create') return undefined
  const cursor = heldCursors.find(
    (item) =>
      item.project === input.project.name &&
      item.workflowKey === taskKey &&
      fixesDefect({ workflow: item.workflowSlug, flow: item.flow }) &&
      item.closed,
  )
  if (!cursor?.closed) return undefined
  const closed = closedStepsFromTrail(cursor.closed)
  const measurement = classMeasurementFromClosedSteps(closed)
  if (!measurement) return undefined
  const worktree = resolvedClassGuardWorktree(
    heldCursorWorktree(cursor),
    input.cwd,
    input.branch,
    readTree,
  )
  const recordedMeasurementCwd =
    measurement.execId === undefined
      ? undefined
      : classMeasurementExecCwd(database, measurement.execId)
  const classGuard = decidePullRequestClassGuard({
    body: input.body ?? '',
    measurement,
    implementClosedAt: measurement.implementClosedAt,
    execs: classMeasurementExecsForSession(database, harnessSession ?? '').map((entry) => ({
      ...entry,
      cwd: realpathOrLexical(entry.cwd),
    })),
    worktree,
    checkoutRoots: input.checkoutRoots,
    measurementCwd: recordedMeasurementCwd ? realpathOrLexical(recordedMeasurementCwd) : undefined,
  })
  if (classGuard.kind === 'refuse') {
    passClassGuardRefusal(classGuard.refusal, input.branch, input.tip)
    return `class guard admitted by override: ${renderRefusal(classGuard.refusal)}`
  }
  return undefined
}
