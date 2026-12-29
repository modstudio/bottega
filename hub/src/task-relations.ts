import { listTasks, lookupTasks, showTask } from './task.ts'
import { relationKeys, relationsFromRows, type TaskRelations } from './task-relation-rows.ts'

/** Read through the task's own operations, so a hosted install answers from the record. */
export async function readTaskRelations(key: string, recordId: string): Promise<TaskRelations> {
  const { task, documents } = await showTask(key, { recordId })
  const { named, wanted } = relationKeys(task, documents)
  // The lookup also returns each named task's parents, which covers this task's own.
  const [found, children] = await Promise.all([
    wanted.length ? lookupTasks(task.project, wanted) : [],
    listTasks({ project: task.project, parent: task.key }),
  ])
  return relationsFromRows({ task, named, found, children })
}
