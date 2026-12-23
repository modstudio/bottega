// concern: task shape measure
/** Counts the tasks that break the task shape, by status. Pure over task rows; reads no store. */
import { taskDescriptionRule, taskTitleRule } from '../../shared/task-shape.ts'
import type { TaskRow } from './task-row.ts'

type MeasuredTask = Pick<TaskRow, 'title' | 'body' | 'source' | 'status_category'>

type TaskShapeCounts = {
  tasks: number
  breaking: number
  title: number
  description: number
}

export type TaskShapeReport = TaskShapeCounts & {
  /** Tracker tasks, whose description lives in their tracker and is not judged here. */
  descriptionsNotJudged: number
  byStatus: Record<string, TaskShapeCounts>
}

const emptyCounts = (): TaskShapeCounts => ({ tasks: 0, breaking: 0, title: 0, description: 0 })

export function measureTaskShape(tasks: readonly MeasuredTask[]): TaskShapeReport {
  const total = emptyCounts()
  const byStatus: Record<string, TaskShapeCounts> = {}
  let descriptionsNotJudged = 0
  for (const task of tasks) {
    const judged = task.source === 'local'
    if (!judged) descriptionsNotJudged++
    const title = taskTitleRule(task.title ?? '') !== null
    const description = judged && taskDescriptionRule(task.body) !== null
    const status = task.status_category ?? 'unknown'
    byStatus[status] ??= emptyCounts()
    for (const counts of [total, byStatus[status]]) {
      counts.tasks++
      if (title) counts.title++
      if (description) counts.description++
      if (title || description) counts.breaking++
    }
  }
  return { ...total, descriptionsNotJudged, byStatus }
}

export function formatTaskShapeReport(report: TaskShapeReport): string {
  const row = (status: string, counts: TaskShapeCounts) =>
    `${status.padEnd(10)} ${counts.breaking} of ${counts.tasks} break the shape (title ${counts.title}, description ${counts.description})`
  return [
    ...Object.entries(report.byStatus)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([status, counts]) => row(status, counts)),
    row('total', report),
    `descriptions not judged: ${report.descriptionsNotJudged} tracker tasks (title only)`,
  ].join('\n')
}
