// concern: task-relation-rows
/** Which tasks relate to one task, decided from stored rows, for local and hosted reads alike. */

import { TASK_KEY_PATTERN } from '../../shared/prose/prose-mask.ts'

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
export const RELATION_CHILD_LIMIT = 50
const MENTIONED = 12
const NAMED_KEYS = 30

type RelationRow = {
  record_id: string
  key: string
  title: string | null
  status_category: string | null
  parent_key?: string | null
}

const related = (row: RelationRow): RelatedTask => ({
  key: row.key,
  recordId: row.record_id,
  title: row.title,
  statusCategory: row.status_category,
})

/** The task keys the texts name, once each and in order. */
export function namedTaskKeys(texts: readonly (string | null | undefined)[]): string[] {
  const pattern = new RegExp(TASK_KEY_PATTERN.source, 'g')
  return [...new Set(texts.flatMap((text) => text?.match(pattern) ?? []))]
}

export function relationsFromRows({
  task,
  named,
  found,
  children,
}: {
  task: RelationRow
  named: readonly string[]
  /** The named tasks and this task's parents. */
  found: readonly RelationRow[]
  children: readonly RelationRow[]
}): TaskRelations {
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
    children: children.slice(0, RELATION_CHILD_LIMIT).map(related),
    mentioned: named
      .filter((name) => !shown.has(name))
      .flatMap((name) => byKey.get(name) ?? [])
      .slice(0, MENTIONED)
      .map(related),
  }
}

/** The tasks to look up for one task: its parent, then what its description and documents name. */
export function relationKeys(
  task: { body?: string | null; parent_key?: string | null },
  documents: readonly { title: string; body?: string | null }[],
): { named: string[]; wanted: string[] } {
  const named = namedTaskKeys([
    task.body,
    ...documents
      .filter((document) => !document.title.startsWith('attached-text:'))
      .map((document) => document.body),
  ])
  const parent = task.parent_key ? [task.parent_key] : []
  return { named, wanted: [...new Set([...parent, ...named])].slice(0, NAMED_KEYS) }
}
