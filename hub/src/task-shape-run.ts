// concern: task shape run
/** Runs one task shape count: applies the date range before any tracker call, reads, measures and records a complete read. Judges no shape and prints nothing. */
import { listCommandTaskDocuments, listCommandTasks } from './task-command-space.ts'
import { readCompleteReads, writeCompleteReads } from './task-shape-complete-reads.ts'
import {
  advanceCompleteReads,
  describeShapeRange,
  inShapeRange,
  planShapeRange,
  requestedShapeRange,
} from './task-shape-range.ts'
import {
  readsClosedDescriptions,
  readTaskShapeDescriptions,
  type TaskShapeReadDependencies,
} from './task-shape-read.ts'
import { measureTaskShape } from './task-shape-report.ts'

type TaskShapeOptions = {
  project?: string
  since?: string
  until?: string
  list?: boolean
  closed: number
  calls: number
  seconds: number
}

type TaskShapeRunDependencies = {
  env?: Record<string, string | undefined>
  now?: () => Date
  tasks?: typeof listCommandTasks
  documents?: typeof listCommandTaskDocuments
  read?: TaskShapeReadDependencies
}

export async function countTaskShape(
  options: TaskShapeOptions,
  dependencies: TaskShapeRunDependencies = {},
) {
  const requested = requestedShapeRange(options)
  const env = dependencies.env ?? process.env
  const now = (dependencies.now ?? (() => new Date()))()
  const reads = readCompleteReads(env)
  const listed = await (dependencies.tasks ?? listCommandTasks)({ project: options.project })
  const readClosed = readsClosedDescriptions(options.list, options.closed)
  const plan = planShapeRange({
    requested,
    projects: listed.map((task) => task.project),
    reads,
    readsClosed: readClosed,
    now,
  })
  const read = await readTaskShapeDescriptions(
    // A task its tracker no longer has cannot be read, and there is nothing left to judge.
    listed.filter(
      (task) =>
        inShapeRange(plan, task) &&
        !(task.status === 'deleted' && task.status_category === 'dropped'),
    ),
    { calls: options.calls, seconds: options.seconds, readClosed },
    dependencies.read,
  )
  const report = measureTaskShape(
    read.tasks,
    options.closed,
    await (dependencies.documents ?? listCommandTaskDocuments)(options.project),
  )
  // Each project records on its own: one with an unread description has a reason, and keeps its mark.
  const advanced = advanceCompleteReads(
    reads,
    plan,
    now.toISOString(),
    new Set(Object.keys(read.unreadReasons)),
  )
  const unsaved = advanced ? writeCompleteReads(env, advanced) : null
  return {
    range: plan.range,
    projects: plan.projects,
    rangeLine: describeShapeRange(plan),
    report,
    unreadReasons: read.unreadReasons,
    unsaved,
  }
}
