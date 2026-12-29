// concern: finished change close adapter
/** Collects project evidence for workflow, branch, sweep and command callers. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleChangeRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { TASK_STATUSES } from '../../../shared/tracker-status-category.ts'
import { db, sessionId } from '../database/db.ts'
import { observeGitRef } from '../git/git-environment.ts'
import { closeFinishedChange } from '../lifecycle/change-close.ts'
import type { ChangeCloseFacts } from '../lifecycle/change-close-decision.ts'
import { latestAttemptByStage } from '../lifecycle/lifecycle-next.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { liveClaimsForTree, provisionAttemptAlive } from '../lifecycle/tree-liveness.ts'
import { type Project, projectByName, projects } from '../project/project-read.ts'
import { projectForTaskKey } from '../project/projects.ts'
import { machineId } from '../record/machine-identity.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'
import { TERMINAL_RUN_STATUS_SQL } from '../run/run-status.ts'
import { readProjectTaskList } from './project-task-list.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import { workflowCursorBoundChange } from './workflow-cursor-change-arguments.ts'
import { taskKeyMap, taskReferenceForProjectKey } from './workflow-task-reference.ts'

type CloseSelection = { taskKey?: string; project?: string; changeId?: string; branch?: string }
type CloseOptions = CloseSelection & {
  dryRun?: boolean
  automatic?: boolean
  print(line: string): void
  database?: Database
  session?: string | null
  taskFlowClient?: RecordTaskFlowClient
}

type Disposal = { branch: string; reason: string; disposed_at: string }

export function recordedDisposal(
  change: LifecycleChangeRecord,
  branch: string,
  rows: readonly Disposal[],
) {
  return rows.some(
    (row) =>
      row.branch === branch &&
      row.reason !== 'change-release' &&
      Date.parse(row.disposed_at) > Date.parse(change.createdAt),
  )
}

type LocalRun = { project_record_id: string; launch_key: string; number: number }

function readLocalRuns(database: Database) {
  return Map.groupBy(
    database
      .query<LocalRun, []>(
        `SELECT project_record_id, launch_key, number FROM run
       WHERE launch_key IS NOT NULL AND status NOT IN ${TERMINAL_RUN_STATUS_SQL}`,
      )
      .all(),
    (run) => run.project_record_id,
  )
}

function selectedProjects(options: CloseSelection, database: Database): Project[] {
  if (options.project) {
    const project = projectByName(options.project, database)
    if (!project) throw new Error(`unknown project ${options.project}`)
    return !options.changeId && !options.branch && !project.settings.worktree?.create_through_change
      ? []
      : [project]
  }
  const registered = projects(undefined, database)
  if (options.taskKey) {
    const project = projectForTaskKey(options.taskKey, registered)
    if (!project?.settings.worktree?.create_through_change)
      throw new Error(
        `cannot resolve a change-managed project for ${options.taskKey}; inspect ${PLATFORM_SLUG} project list`,
      )
    return [project]
  }
  return registered.filter((project) => project.settings.worktree?.create_through_change)
}

async function projectEvidence(project: Project, database: Database, options: CloseOptions) {
  const client = recordApiClient()
  const destinationSpaceId = await requireProjectRecordDestination(
    project.name,
    project.settings,
    client,
  )
  const [tasks, cursors] = await Promise.all([
    readProjectTaskList(project.name),
    taskFlowReadStore(database, options.taskFlowClient ?? client).listOpenStages({
      project: project.name,
    }),
  ])
  const disposals = database
    .query<Disposal, [string]>(
      'SELECT branch, reason, disposed_at FROM branch_disposal WHERE project_record_id=?',
    )
    .all(project.recordId)
  return {
    service: lifecycleService(client),
    destination: { destinationSpaceId },
    tasks: taskKeyMap(tasks),
    cursors: Map.groupBy(cursors, (cursor) => workflowCursorBoundChange(cursor.args)),
    disposals,
  }
}

type ProjectEvidence = Awaited<ReturnType<typeof projectEvidence>>

async function claimedRuns(
  evidence: ProjectEvidence,
  resources: readonly LifecycleResourceRecord[],
) {
  const live: string[] = []
  for (const resource of resources) {
    const claims = await evidence.service.claims({ resourceId: resource.id }, evidence.destination)
    const { liveClaims } = await liveClaimsForTree({ claims, attemptAlive: provisionAttemptAlive })
    live.push(...liveClaims.map((claim) => claim.holderId))
  }
  return live
}

function closeFactsReader(input: {
  change: LifecycleChangeRecord
  evidence: ProjectEvidence
  project: Project
  resources: LifecycleResourceRecord[]
  machine: string
  session: string | null
  runs: readonly LocalRun[]
}) {
  const { change, evidence, project, machine, session, runs } = input
  const { service, destination } = evidence
  const selector = { changeId: change.id }
  let first = true
  return async (): Promise<ChangeCloseFacts> => {
    const initial = first
    first = false
    const [current, attempts, resources] = await Promise.all([
      initial ? change : service.get(change.id, destination),
      service.attempts(selector, destination),
      initial ? input.resources : service.resources(selector, destination),
    ])
    const branch = resources.find((row) => row.kind === 'tree')?.branch ?? null
    const ref = branch ? observeGitRef(project.path, `refs/heads/${branch}`) : null
    const task = taskReferenceForProjectKey(evidence.tasks, project.name, change.taskKey)
    return {
      change: current,
      attempts: latestAttemptByStage(attempts),
      resources,
      liveRuns: [
        ...runs.filter((run) => run.launch_key === change.taskKey).map((run) => `#${run.number}`),
        ...(await claimedRuns(evidence, resources)),
      ],
      openCursors: (evidence.cursors.get(change.id) ?? []).map(
        (cursor) => `${cursor.project}:${cursor.id}`,
      ),
      machine,
      session,
      now: Date.now(),
      branch:
        branch && ref
          ? { name: branch, state: ref.outcome === 'failed' ? 'unreadable' : ref.outcome }
          : null,
      disposed: branch !== null && recordedDisposal(current, branch, evidence.disposals),
      taskCategory:
        TASK_STATUSES.find((status) => status === task?.status_category) ?? 'unreadable',
    }
  }
}

function closeFailure(label: string, key: string | undefined, cause: unknown): string {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return `${label} could not close (${detail.replaceAll(/\s+/g, ' ')}); retry ${PLATFORM_SLUG} change close${key ? ` ${key}` : ''}`
}

type Counts = { done: number; abandoned: number; keep: number; failed: number }
type PassContext = {
  counts: Counts
  machine: string
  session: string | null
  runs: ReadonlyMap<string, LocalRun[]>
}

async function closeOne(
  change: LifecycleChangeRecord,
  project: Project,
  evidence: ProjectEvidence,
  options: CloseOptions,
  context: PassContext,
) {
  const { service, destination } = evidence
  const label = `${project.name}:${change.taskKey} ${change.id}`
  try {
    const resources = await service.resources({ changeId: change.id }, destination)
    if (
      options.branch &&
      !resources.some((row) => row.kind === 'tree' && row.branch === options.branch)
    )
      return
    const decision = await closeFinishedChange(
      {
        read: closeFactsReader({
          change,
          evidence,
          project,
          resources,
          machine: context.machine,
          session: context.session,
          runs: context.runs.get(project.recordId) ?? [],
        }),
        take: (session) =>
          service.takeLease(
            change.id,
            { session, machine: context.machine, ttlSeconds: 900 },
            destination,
          ),
        release: (session, epoch) =>
          service.releaseLease(change.id, { session, epoch }, destination),
        close: (write) => service.close(change.id, write, destination),
      },
      options.dryRun === true,
    )
    if (decision.kind === 'close') {
      context.counts[decision.outcome]++
      options.print(
        `${label}: ${options.dryRun ? 'close' : 'closed'} as ${decision.outcome} because ${decision.reason}`,
      )
    } else {
      context.counts.keep++
      if (!options.automatic) options.print(`${label}: keep because ${decision.reason}`)
      else if (options.branch || options.changeId)
        options.print(closeFailure(label, change.taskKey, decision.reason))
    }
  } catch (cause) {
    context.counts.failed++
    options.print(closeFailure(label, change.taskKey, cause))
  }
}

async function closeProject(
  project: Project,
  database: Database,
  options: CloseOptions,
  context: PassContext,
) {
  const evidence = await projectEvidence(project, database, options)
  if (options.changeId) {
    const change = await evidence.service.get(options.changeId, evidence.destination)
    await closeOne(change, project, evidence, options, context)
    return
  }
  let after: string | undefined
  do {
    const page = await evidence.service.list(
      {
        projectId: project.recordId,
        taskKey: options.taskKey,
        open: true,
        after,
      },
      evidence.destination,
    )
    const open = page.items.filter((change) => change.outcome === null)
    for (let index = 0; index < open.length; index += 4) {
      await Promise.all(
        open
          .slice(index, index + 4)
          .map((change) => closeOne(change, project, evidence, options, context)),
      )
    }
    after = page.nextCursor ?? undefined
  } while (after)
}

export async function closeFinishedChanges(options: CloseOptions): Promise<Counts> {
  const counts = { done: 0, abandoned: 0, keep: 0, failed: 0 }
  try {
    const database = options.database ?? db()
    const selected = selectedProjects(options, database)
    if (!selected.length) return counts
    const context = {
      counts,
      machine: machineId(),
      session: options.session === undefined ? sessionId(database) : options.session,
      runs: readLocalRuns(database),
    }
    for (const project of selected) {
      try {
        await closeProject(project, database, options, context)
      } catch (cause) {
        counts.failed++
        options.print(
          closeFailure(options.changeId ?? options.branch ?? project.name, options.taskKey, cause),
        )
      }
    }
  } catch (cause) {
    counts.failed++
    options.print(
      closeFailure(
        options.changeId ?? options.branch ?? options.project ?? 'change pass',
        options.taskKey,
        cause,
      ),
    )
  }
  return counts
}

export async function closeFinishedCursorChange(
  row: { project: string; workflow_key: string; args: string },
  context: {
    session?: string | null
    taskFlowClient?: RecordTaskFlowClient
    closeCursorChange?: (changeId: string) => Promise<void>
  },
  database: Database,
): Promise<string | null> {
  const changeId = workflowCursorBoundChange(row.args)
  if (!changeId) return null
  const lines: string[] = []
  try {
    if (context.closeCursorChange) await context.closeCursorChange(changeId)
    else
      await closeFinishedChanges({
        changeId,
        project: row.project,
        taskKey: row.workflow_key || undefined,
        automatic: true,
        database,
        session: context.session,
        taskFlowClient: context.taskFlowClient,
        print: (line) => lines.push(line),
      })
  } catch (cause) {
    lines.push(closeFailure(changeId, row.workflow_key || undefined, cause))
  }
  return lines.length ? lines.join('\n') : null
}
