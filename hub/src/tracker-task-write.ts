import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { TRACKER_PROTOCOLS } from '../../shared/tracker-actions.ts'
import { isFinishedTaskStatus, type StatusCategory } from '../../shared/tracker-status-category.ts'
import {
  resolveTrackerWriteState,
  type TrackerTask,
  trackerSourceFor,
  trackerWriteCategory,
} from '../../shared/trackers.ts'
import { observeTrackerTask } from './ingest/trackers.ts'
import { classifyTaskBranches, clearTaskContext } from './orch.ts'
import { projects, type RegisteredProject } from './projects.ts'
import {
  closeTask,
  commentTask,
  localTaskStatusCategory,
  prepareDoneTransition,
  setTask,
  showTask,
  type TaskChanges,
  type TaskComment,
} from './task.ts'
import type { Attribution } from './task-attribution.ts'
import type { TaskScope } from './task-identity.ts'
import type { TaskRow } from './task-row.ts'
import {
  type AbandonedTaskCursor,
  abandonPlannedTaskCursors,
  type openTaskWorkflowCursors,
  planOpenTaskCursorClose,
  type TaskCursorAbandon,
  type TaskCursorClosePlan,
} from './task-workflow-cursors.ts'
import type { HostedTaskWriteOptions } from './task-write-destination.ts'
import { type TrackerConnectionDependencies, withTrackerConnection } from './tracker-connection.ts'

type TrackerWriteDependencies = TrackerConnectionDependencies & {
  registeredProjects?: () => RegisteredProject[]
  observe?: typeof observeTrackerTask
  classify?: typeof classifyTaskBranches
  localSet?: typeof setTask
  localClose?: typeof closeTask
  localComment?: typeof commentTask
  clearContext?: typeof clearTaskContext
  listCursors?: typeof openTaskWorkflowCursors
  abandonCursor?: TaskCursorAbandon
  callingSession?: string | null
}
type TrackerWriteOptions = {
  force?: boolean
  expectedRevision?: number
  abandonReason?: string
  confirm: string
  /** The destination the write belongs to, so a hosted local row lands where its caller read it. */
  hosted?: HostedTaskWriteOptions
  verifyHostedParent?: (key: string, project: string) => Promise<void>
  cursorAbandoned?: (cursor: AbandonedTaskCursor) => void
}

async function planTaskCursorClose(
  task: TaskRow,
  category: StatusCategory,
  options: TrackerWriteOptions,
  dependencies: TrackerWriteDependencies,
): Promise<TaskCursorClosePlan | null> {
  return planOpenTaskCursorClose(task.project, task.key, category, {
    list: dependencies.listCursors,
    abandon: dependencies.abandonCursor,
    callingSession: dependencies.callingSession,
    onAbandoned: options.cursorAbandoned,
  })
}

/**
 * Stored context ends with its task. The status is already written, so a failed clear is
 * reported and left for the machine sweep.
 */
async function clearFinishedContext(
  task: TaskRow,
  dependencies: TrackerWriteDependencies,
): Promise<void> {
  if (!isFinishedTaskStatus(task.status_category)) return
  try {
    await (dependencies.clearContext ?? clearTaskContext)(task.key)
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).replaceAll(/\s+/g, ' ')
    console.error(
      `task ${task.key} is ${task.status_category}; its stored context was not cleared: ${detail}; clear it with: ${PLATFORM_SLUG} agent context clear --task ${task.key}`,
    )
  }
}

async function abandonAfterWrite(
  task: TaskRow,
  plan: TaskCursorClosePlan | null,
): Promise<TaskRow> {
  if (!plan) return task
  await abandonPlannedTaskCursors(plan, task)
  return task
}

function registeredProjectFor(
  task: TaskRow,
  dependencies: TrackerWriteDependencies,
): RegisteredProject {
  const project = (dependencies.registeredProjects ?? projects)().find(
    (candidate) => candidate.name === task.project,
  )
  if (!project) throw new Error(`unknown project '${task.project}'`)
  return project
}

function validStateRefusal(project: RegisteredProject, status: string): Error {
  const valid = Object.keys(project.settings.tracker?.states ?? {})
  return new Error(
    `status ${status} does not resolve to exactly one state for project ${project.name}; valid states: ${valid.join(', ') || '(none)'}`,
  )
}

function resolveExternalStatus(
  project: RegisteredProject,
  requested: string,
): { status: string; category: StatusCategory } {
  const protocol = project.settings.tracker?.protocol
  if (!protocol || !TRACKER_PROTOCOLS.includes(protocol as (typeof TRACKER_PROTOCOLS)[number])) {
    throw new Error(
      `tracker status write refused: project ${project.name} has ${protocol ? `unrecognized protocol ${protocol}` : 'no protocol'}; set it with: ${PLATFORM_SLUG} project set ${project.name} --settings '{"tracker":{"protocol":"<protocol>"}}'`,
    )
  }
  const category = trackerWriteCategory(project.settings.tracker ?? {}, requested)
  if (!category) throw validStateRefusal(project, requested)
  const status = resolveTrackerWriteState(
    project.name,
    project.settings.tracker ?? {},
    protocol as (typeof TRACKER_PROTOCOLS)[number],
    category,
  )
  if (!status) throw validStateRefusal(project, requested)
  return { status, category }
}

async function writeExternalStatus(
  task: TaskRow,
  project: RegisteredProject,
  status: string,
  category: StatusCategory,
  confirm: string,
  dependencies: TrackerWriteDependencies,
): Promise<TaskRow> {
  const source = trackerSourceFor(project)
  if (!source?.writeStatus) {
    throw new Error(
      `task ${task.key}'s tracker protocol ${project.settings.tracker?.protocol ?? '(missing)'} has no status writer`,
    )
  }
  const result = await withTrackerConnection(
    project,
    (client) =>
      source.writeStatus!(
        client,
        { externalId: task.external_id, key: task.key },
        status,
        category,
        confirm,
      ),
    dependencies,
  )
  const observed: TrackerTask = {
    externalId: task.external_id,
    key: task.key,
    project: task.project,
    title: task.title ?? '',
    status: result.status,
    category: result.category,
    updatedAt: null,
    assignee: task.assignee,
  }
  await (dependencies.observe ?? observeTrackerTask)(
    observed,
    undefined,
    project.settings.keyPrefixes ?? [],
  )
  if (result.refusal) throw new Error(result.refusal)
  return (await showTask(task.key, { recordId: task.record_id })).task
}

async function prepareExternalDoneTransition(
  task: TaskRow,
  attribution: Attribution,
  abandonReason: string | undefined,
  dependencies: TrackerWriteDependencies,
): Promise<void> {
  await prepareDoneTransition(task, attribution, {
    abandonReason,
    classify: dependencies.classify ?? classifyTaskBranches,
    externalAbandonRefusal: `task ${task.key}'s tracker has no comment writer, so --abandon cannot record its reason; land each branch or delete it, then retry`,
  })
}

export async function setTaskThroughTracker(
  key: string,
  scope: TaskScope,
  changes: TaskChanges,
  attribution: Attribution,
  options: TrackerWriteOptions,
  dependencies: TrackerWriteDependencies = {},
): Promise<TaskRow> {
  const current = (await showTask(key, scope)).task
  const requestedCategory = changes.status
    ? current.source === 'local'
      ? localTaskStatusCategory(changes.status)
      : undefined
    : undefined
  if (current.source === 'local') {
    const plan =
      requestedCategory === 'done' || requestedCategory === 'dropped'
        ? await planTaskCursorClose(current, requestedCategory, options, dependencies)
        : null
    const written = await (dependencies.localSet ?? setTask)(
      key,
      scope,
      changes,
      attribution,
      options,
    )
    if (changes.status !== undefined) await clearFinishedContext(written, dependencies)
    return abandonAfterWrite(written, plan)
  }
  const project = registeredProjectFor(current, dependencies)
  const fields = Object.keys(changes)
  if (fields.length !== 1 || changes.status === undefined) {
    const unsupported = fields.filter((field) => field !== 'status').join(', ') || 'other fields'
    throw new Error(
      `task ${current.key}'s external tracker can only set status; set ${unsupported} in a separate call where supported`,
    )
  }
  const resolved = resolveExternalStatus(project, changes.status)
  const { status, category } = resolved
  const plan =
    category === 'done' || category === 'dropped'
      ? await planTaskCursorClose(current, category, options, dependencies)
      : null
  if (category === 'done') {
    await prepareExternalDoneTransition(current, attribution, options.abandonReason, dependencies)
  }
  const written = await writeExternalStatus(
    current,
    project,
    status,
    category,
    options.confirm,
    dependencies,
  )
  await clearFinishedContext(written, dependencies)
  return abandonAfterWrite(written, plan)
}

export async function closeTaskThroughTracker(
  key: string,
  scope: TaskScope,
  attribution: Attribution,
  options: Pick<TrackerWriteOptions, 'abandonReason' | 'confirm'>,
  dependencies: TrackerWriteDependencies = {},
): Promise<TaskRow> {
  const current = (await showTask(key, scope)).task
  if (current.source === 'local') {
    const closed = await (dependencies.localClose ?? closeTask)(key, scope, attribution, options)
    await clearFinishedContext(closed, dependencies)
    return closed
  }
  const project = registeredProjectFor(current, dependencies)
  await prepareExternalDoneTransition(current, attribution, options.abandonReason, dependencies)
  const done = resolveExternalStatus(project, 'done')
  const closed = await writeExternalStatus(
    current,
    project,
    done.status,
    done.category,
    options.confirm,
    dependencies,
  )
  await clearFinishedContext(closed, dependencies)
  return closed
}

export async function commentTaskThroughTracker(
  key: string,
  scope: TaskScope,
  body: string,
  attribution: Attribution,
  dependencies: TrackerWriteDependencies = {},
): Promise<TaskComment> {
  const current = (await showTask(key, scope)).task
  if (current.source === 'local') {
    return (dependencies.localComment ?? commentTask)(key, scope, body, attribution)
  }
  const project = registeredProjectFor(current, dependencies)
  if (project.settings.tracker?.protocol === 'array-mcp') {
    throw new Error(
      `task ${current.key}'s array-mcp tracker exposes no comment action; record the text on the workflow cursor with: ${PLATFORM_SLUG} workflow attach --cursor <cursor> --file <path>`,
    )
  }
  throw new Error(`task ${current.key} is not local`)
}
