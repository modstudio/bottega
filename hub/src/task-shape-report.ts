// concern: task shape measure
/** Counts and lists the tasks that break the task shape. Pure over task rows whose descriptions are already read; reads no store or tracker. */
import { taskDescriptionRule, taskTitleRule } from '../../shared/task-shape.ts'
import { isFinishedTaskStatus } from '../../shared/tracker-status-category.ts'
import type { TaskRow } from './task-row.ts'

export type MeasuredTask = Pick<
  TaskRow,
  'key' | 'project' | 'title' | 'body' | 'status_category'
> & {
  /** The description could not be read, so it is neither conforming nor breaking. */
  descriptionUnread?: boolean
}

type TaskShapeCounts = {
  tasks: number
  breaking: number
  title: number
  description: number
  unread: number
}

type BreakingTask = {
  project: string
  key: string
  status: string
  title: boolean
  description: boolean
  descriptionLength: number
}

export type TaskShapeReport = {
  unfinished: TaskShapeCounts
  closed: TaskShapeCounts
  /** The unfinished tasks only, by status. */
  byStatus: Record<string, TaskShapeCounts>
  unfinishedBreaking: BreakingTask[]
  /** The breaking closed tasks with the longest descriptions. */
  closedLongest: BreakingTask[]
}

const emptyCounts = (): TaskShapeCounts => ({
  tasks: 0,
  breaking: 0,
  title: 0,
  description: 0,
  unread: 0,
})

function judged(task: MeasuredTask): BreakingTask {
  return {
    project: task.project,
    key: task.key,
    status: task.status_category ?? 'unknown',
    title: taskTitleRule(task.title ?? '') !== null,
    description: !task.descriptionUnread && taskDescriptionRule(task.body) !== null,
    descriptionLength: task.body?.length ?? 0,
  }
}

function count(counts: TaskShapeCounts, found: BreakingTask, unread: boolean): void {
  counts.tasks++
  if (found.title) counts.title++
  if (found.description) counts.description++
  if (found.title || found.description) counts.breaking++
  if (unread) counts.unread++
}

export function measureTaskShape(
  tasks: readonly MeasuredTask[],
  closedListed: number,
): TaskShapeReport {
  const report: TaskShapeReport = {
    unfinished: emptyCounts(),
    closed: emptyCounts(),
    byStatus: {},
    unfinishedBreaking: [],
    closedLongest: [],
  }
  for (const task of tasks) {
    const found = judged(task)
    const closed = isFinishedTaskStatus(task.status_category)
    const unread = task.descriptionUnread === true
    count(closed ? report.closed : report.unfinished, found, unread)
    if (!closed) {
      report.byStatus[found.status] ??= emptyCounts()
      count(report.byStatus[found.status]!, found, unread)
    }
    if (found.title || found.description)
      (closed ? report.closedLongest : report.unfinishedBreaking).push(found)
  }
  report.closedLongest = report.closedLongest
    .sort((a, b) => b.descriptionLength - a.descriptionLength || a.key.localeCompare(b.key))
    .slice(0, closedListed)
  return report
}

const countsLine = (label: string, counts: TaskShapeCounts): string =>
  `${label.padEnd(12)} ${counts.breaking} of ${counts.tasks} break the shape (title ${counts.title}, description ${counts.description}); ${counts.unread} descriptions unread`

const listedLine = (task: BreakingTask): string => {
  const broken = [task.title ? 'title' : null, task.description ? 'description' : null]
  return `  ${task.key}  ${task.project}  ${task.status}  ${broken.filter(Boolean).join(', ')}  (${task.descriptionLength} characters)`
}

export function formatTaskShapeReport(
  report: TaskShapeReport,
  options: { list?: boolean; unreadReasons?: Readonly<Record<string, string>> } = {},
): string {
  return [
    countsLine('unfinished', report.unfinished),
    ...Object.entries(report.byStatus)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([status, counts]) => countsLine(`  ${status}`, counts)),
    countsLine('closed', report.closed),
    ...Object.entries(options.unreadReasons ?? {}).map(
      ([project, reason]) => `unread in ${project}: ${reason}`,
    ),
    ...(options.list
      ? [
          'unfinished tasks that break the shape:',
          ...report.unfinishedBreaking.map(listedLine),
          'closed tasks that break the shape, longest descriptions first:',
          ...report.closedLongest.map(listedLine),
        ]
      : []),
  ].join('\n')
}
