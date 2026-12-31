// concern: task shape tracker read
/** Reads the descriptions the task shape measure needs from each project's tracker, within a bound on calls and time. A description it cannot read is marked unread. Judges no shape. */
import { isProseMirrorDocument } from '../../shared/task-shape.ts'
import { isFinishedTaskStatus } from '../../shared/tracker-status-category.ts'
import { type TrackerSource, trackerSourceFor } from '../../shared/trackers.ts'
import { failureDetail } from './mcp.ts'
import { projects, type RegisteredProject } from './projects.ts'
import type { TaskRow } from './task-row.ts'
import type { MeasuredTask } from './task-shape-report.ts'
import { withTrackerConnection } from './tracker-connection.ts'

export const TASK_SHAPE_READ_CALLS = 8000
export const TASK_SHAPE_READ_SECONDS = 300
const READS_AT_ONCE = 4
/** A tracker that says it is rate limited is asked again after this wait, doubled each time. */
const RATE_LIMIT_WAIT_MS = 2000
const RATE_LIMITED = /\b429\b|too many requests/i

type ReadBound = { calls: number; deadline: number }

export type TaskShapeReadDependencies = {
  registered?: () => RegisteredProject[]
  sourceFor?: typeof trackerSourceFor
  connect?: typeof withTrackerConnection
  rateLimitWaitMs?: number
}

type Read = {
  bound: ReadBound
  descriptions: Map<TaskRow, string>
  /** The first failure of each project, which says why its tasks are unread. */
  reasons: Record<string, string>
}

const messageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause)

/** A reason is printed, so a failure naming a credential is redacted. */
const reasonOf = (cause: unknown): string => failureDetail(cause, '').slice(0, 200)

const exhausted = (bound: ReadBound): boolean => bound.calls <= 0 || Date.now() >= bound.deadline

async function beforeDeadline<T>(work: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('the read time bound was reached')),
      Math.max(0, deadline - Date.now()),
    )
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}

/** One tracker call within the bound, asked again while the tracker is rate limiting. */
async function boundedCall(
  call: () => Promise<unknown>,
  bound: ReadBound,
  firstWaitMs: number,
): Promise<unknown> {
  for (let wait = firstWaitMs; ; wait *= 2) {
    if (exhausted(bound)) throw new Error('the read call or time bound was reached')
    bound.calls--
    try {
      return await beforeDeadline(call(), bound.deadline)
    } catch (cause) {
      if (!RATE_LIMITED.test(messageOf(cause)) || Date.now() + wait >= bound.deadline) throw cause
      await Bun.sleep(wait)
    }
  }
}

async function readTask(
  source: TrackerSource,
  client: Parameters<NonNullable<TrackerSource['readText']>>[0],
  task: TaskRow,
  read: Read,
): Promise<void> {
  try {
    const body = source.readBody
      ? await source.readBody(client, task.key)
      : (await source.readText!(client, task.key))?.body
    if (body === undefined || body === null) throw new Error(`tracker has no task ${task.key}`)
    if (isProseMirrorDocument(body))
      throw new Error(`${task.key} has a ProseMirror description, which is not judged`)
    read.descriptions.set(task, body)
  } catch (cause) {
    read.reasons[task.project] ??= reasonOf(cause)
  }
}

async function readProject(
  project: RegisteredProject,
  queue: TaskRow[],
  read: Read,
  dependencies: TaskShapeReadDependencies,
): Promise<void> {
  const source = (dependencies.sourceFor ?? trackerSourceFor)(project)
  if (!source?.readText) throw new Error('the project has no tracker task text reader')
  await (dependencies.connect ?? withTrackerConnection)(project, async (connection) => {
    const client = {
      callTool: (name: string, args: Record<string, unknown>) =>
        boundedCall(
          () => connection.callTool(name, args),
          read.bound,
          dependencies.rateLimitWaitMs ?? RATE_LIMIT_WAIT_MS,
        ),
    }
    const worker = async () => {
      while (queue.length && !exhausted(read.bound))
        await readTask(source, client, queue.shift()!, read)
    }
    await Promise.all(Array.from({ length: READS_AT_ONCE }, worker))
    if (queue.length) read.reasons[project.name] ??= 'the read call or time bound was reached'
  })
}

async function readPass(
  tasks: readonly TaskRow[],
  read: Read,
  dependencies: TaskShapeReadDependencies,
): Promise<void> {
  const registered = (dependencies.registered ?? projects)()
  const queues = Map.groupBy(tasks, (task) => task.project)
  await Promise.all(
    [...queues].map(async ([name, queue]) => {
      try {
        const project = registered.find((candidate) => candidate.name === name)
        if (!project) throw new Error('the project is not registered')
        if (exhausted(read.bound)) throw new Error('the read call or time bound was reached')
        await readProject(project, queue, read, dependencies)
      } catch (cause) {
        read.reasons[name] ??= reasonOf(cause)
      }
    }),
  )
}

/** Closed descriptions are read only when a closed listing is asked for. */
export const readsClosedDescriptions = (list: boolean | undefined, closed: number): boolean =>
  list === true && closed > 0

/**
 * Unfinished tasks are read first, so a bound that is reached leaves closed tasks unread. Closed
 * tasks are read only when `readClosed` asks: there are thousands, on the apps' production servers.
 */
export async function readTaskShapeDescriptions(
  tasks: readonly TaskRow[],
  limits: { calls: number; seconds: number; readClosed: boolean },
  dependencies: TaskShapeReadDependencies = {},
): Promise<{ tasks: MeasuredTask[]; unreadReasons: Record<string, string> }> {
  const read: Read = {
    bound: { calls: limits.calls, deadline: Date.now() + limits.seconds * 1000 },
    descriptions: new Map(),
    reasons: {},
  }
  const tracked = tasks.filter((task) => task.source !== 'local')
  for (const closed of limits.readClosed ? [false, true] : [false])
    await readPass(
      tracked.filter((task) => isFinishedTaskStatus(task.status_category) === closed),
      read,
      dependencies,
    )
  return {
    tasks: tasks.map((task) => {
      if (task.source === 'local') return task
      const body = read.descriptions.get(task)
      return body === undefined ? { ...task, descriptionUnread: true } : { ...task, body }
    }),
    unreadReasons: read.reasons,
  }
}
