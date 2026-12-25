import { listTasks, lookupTasks, showTask } from './task.ts'

type RelatedTask = {
  key: string
  recordId: string
  title: string | null
  statusCategory: string | null
}

export type TaskRelations = {
  /** Parents, the top of the hierarchy first. */
  ancestors: RelatedTask[]
  current: RelatedTask
  children: RelatedTask[]
  /** Tasks the description or documents name that are not already in the hierarchy. */
  mentioned: RelatedTask[]
}

const DEPTH = 6
const CHILDREN = 50
const MENTIONED = 12
const NAMED_KEYS = 30

const related = (row: {
  record_id: string
  key: string
  title: string | null
  status_category: string | null
}): RelatedTask => ({
  key: row.key,
  recordId: row.record_id,
  title: row.title,
  statusCategory: row.status_category,
})

/** Read through the task's own operations, so a hosted install answers from the record. */
export async function readTaskRelations(key: string, recordId: string): Promise<TaskRelations> {
  const { task, documents } = await showTask(key, { recordId })
  const texts = [
    task.body,
    ...documents
      .filter((document) => !document.title.startsWith('attached-text:'))
      .map((document) => document.body),
  ]
  const named = texts.flatMap((text) => text?.match(/\b[A-Z][A-Z0-9]+-\d+\b/g) ?? [])
  const wanted = [...new Set([...(task.parent_key ? [task.parent_key] : []), ...named])].slice(
    0,
    NAMED_KEYS,
  )
  // The lookup also returns each named task's parents, which covers this task's own.
  const [found, children] = await Promise.all([
    wanted.length ? lookupTasks(task.project, wanted) : [],
    listTasks({ project: task.project, parent: task.key }),
  ])
  const byKey = new Map(found.map((row) => [row.key, row]))
  const ancestors: RelatedTask[] = []
  const seen = new Set([task.key])
  let parent = task.parent_key ? byKey.get(task.parent_key) : undefined
  while (parent && ancestors.length < DEPTH && !seen.has(parent.key)) {
    seen.add(parent.key)
    ancestors.unshift(related(parent))
    parent = parent.parent_key ? byKey.get(parent.parent_key) : undefined
  }
  const shown = new Set([...seen, ...children.map((row) => row.key)])
  return {
    ancestors,
    current: related(task),
    children: children.slice(0, CHILDREN).map(related),
    mentioned: [...new Set(named)]
      .filter((name) => !shown.has(name))
      .flatMap((name) => byKey.get(name) ?? [])
      .slice(0, MENTIONED)
      .map(related),
  }
}
