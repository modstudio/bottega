// concern: finished change close adapter
/** Collects project evidence for workflow, branch, sweep and command callers. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleChangeRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { TASK_STATUSES } from '../../../shared/tracker-status-category.ts'
import {
  type BranchDisposalRecord,
  readBranchDisposals,
} from '../branch/branch-disposal-records.ts'
import { db, sessionId } from '../database/db.ts'
import { observeGitRef } from '../git/git-environment.ts'
import { closeFinishedChange } from '../lifecycle/change-close.ts'
import type { ChangeCloseFacts } from '../lifecycle/change-close-decision.ts'
import { changeLabel } from '../lifecycle/change-label.ts'
import { latestAttemptByStage } from '../lifecycle/lifecycle-next.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { liveClaimsForTree, provisionAttemptAlive } from '../lifecycle/tree-liveness.ts'
import { declaredRecordSpace } from '../project/declared-record-space.ts'
import { type Project, projectByName, projects } from '../project/project-read.ts'
import { projectForTaskKey } from '../project/projects.ts'
import {
  lifecycleProjectClient,
  selectLifecycleClient,
} from '../record/lifecycle-client-selection.ts'
import { machineId } from '../record/machine-identity.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import { TERMINAL_RUN_STATUS_SQL } from '../run/run-status.ts'
import { readLocalProjectTasks, readProjectTaskList } from './project-task-list.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import { rowChange, workflowCursorBoundChange } from './workflow-cursor-worktrees.ts'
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

export function recordedDisposal(
  change: LifecycleChangeRecord,
  branch: string,
  rows: readonly BranchDisposalRecord[],
) {
  return rows.some(
    (row) =>
      row.branch === branch &&
      row.reason !== 'change-release' &&
      Date.parse(row.disposed_at) > Date.parse(change.createdAt),
  )
}

type LocalRun = {
  project_record_id: string
  launch_key: string | null
  cursor_record_id: string | null
  number: number
}

function readLocalRuns(database: Database, projectId?: string): LocalRun[] {
  const scope = projectId === undefined ? '' : ' AND project_record_id=?'
  return database
    .query<LocalRun, string[]>(
      `SELECT project_record_id, launch_key, cursor_record_id, number FROM run
       WHERE (launch_key IS NOT NULL OR cursor_record_id IS NOT NULL) AND status NOT IN ${TERMINAL_RUN_STATUS_SQL}${scope}`,
    )
    .all(...(projectId === undefined ? [] : [projectId]))
}

/** Every project a lifecycle store covers, which on a hosted install means a declared space: closing an existing change never depends on the creation switch. */
function selectedProjects(options: CloseSelection, database: Database, local: boolean): Project[] {
  if (options.project) {
    const project = projectByName(options.project, database)
    if (!project) throw new Error(`unknown project ${options.project}`)
    return local || declaredRecordSpace(project.settings) ? [project] : []
  }
  const registered = projects(undefined, database)
  if (options.taskKey) {
    const project = projectForTaskKey(options.taskKey, registered)
    if (!project)
      throw new Error(
        `cannot resolve a project for ${options.taskKey}; inspect ${PLATFORM_SLUG} project list`,
      )
    return [project]
  }
  return local ? registered : registered.filter((project) => declaredRecordSpace(project.settings))
}

async function projectEvidence(
  project: Project,
  database: Database,
  options: CloseOptions,
  counts: Counts,
) {
  const selected = await lifecycleProjectClient(project, { database })
  const { client, destination } = selected
  const [tasks, cursors] = await Promise.all([
    (selected.local ? readLocalProjectTasks : readProjectTaskList)(project.name).catch((cause) => {
      counts.failed++
      const detail = cause instanceof Error ? cause.message : String(cause)
      options.print(
        `${project.name}: task list could not be read (${detail.replaceAll(/\s+/g, ' ')})`,
      )
      return []
    }),
    taskFlowReadStore(
      database,
      options.taskFlowClient ?? (selected.local ? undefined : selected.client),
    ).listOpenStages({
      project: project.name,
    }),
  ])
  return {
    service: lifecycleService(client),
    destination,
    tasks: taskKeyMap(tasks),
    cursors: Map.groupBy(cursors, rowChange),
    disposals: readBranchDisposals(database, project.recordId),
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
  initialRuns: readonly LocalRun[]
  database: Database
}) {
  const { change, evidence, project, machine, session, initialRuns, database } = input
  const { service, destination } = evidence
  const selector = { changeId: change.id }
  let first = true
  return async (): Promise<ChangeCloseFacts> => {
    const initial = first
    first = false
    const [current, attempts, resources] = await Promise.all([
      initial && change.number === null ? change : service.get(change.id, destination),
      service.attempts(selector, destination),
      initial ? input.resources : service.resources(selector, destination),
    ])
    const branch = resources.find((row) => row.kind === 'tree')?.branch ?? null
    const ref = branch ? observeGitRef(project.path, `refs/heads/${branch}`) : null
    const task =
      current.taskKey === null
        ? undefined
        : taskReferenceForProjectKey(evidence.tasks, project.name, current.taskKey)
    const claims = await claimedRuns(evidence, resources)
    const runs = initial ? initialRuns : readLocalRuns(database, project.recordId)
    return {
      change: current,
      attempts: latestAttemptByStage(attempts),
      flowAttempts: attempts,
      pinnedFlow:
        current.number !== null &&
        'workflowVersionId' in current &&
        current.workflowVersionId !== null,
      resources,
      liveRuns: [
        ...runs
          .filter((run) =>
            current.taskKey === null
              ? run.cursor_record_id === current.id
              : run.launch_key === current.taskKey,
          )
          .map((run) => `#${run.number}`),
        ...claims,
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
  database: Database
}

async function closeOne(
  change: LifecycleChangeRecord,
  project: Project,
  evidence: ProjectEvidence,
  options: CloseOptions,
  context: PassContext,
) {
  const { service, destination } = evidence
  const label = `${project.name}:${changeLabel(change, true)} ${change.id}`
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
          initialRuns: context.runs.get(project.recordId) ?? [],
          database: context.database,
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
      else if (options.branch) options.print(`${label} stays open because ${decision.reason}`)
    }
  } catch (cause) {
    context.counts.failed++
    options.print(closeFailure(label, change.taskKey ?? change.id, cause))
  }
}

async function closeProject(
  project: Project,
  database: Database,
  options: CloseOptions,
  context: PassContext,
) {
  const evidence = await projectEvidence(project, database, options, context.counts)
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
    const selected = selectedProjects(options, database, selectLifecycleClient(database).local)
    if (!selected.length) return counts
    const context = {
      counts,
      machine: machineId(),
      session: options.session === undefined ? sessionId(database) : options.session,
      runs: Map.groupBy(readLocalRuns(database), (run) => run.project_record_id),
      database,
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
