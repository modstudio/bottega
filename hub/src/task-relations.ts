import { db } from './db.ts'

export type RelatedTask = {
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

type Row = {
  record_id: string
  key: string
  project: string
  title: string | null
  status_category: string | null
  parent_record_id: string | null
  parent_key: string | null
  body: string | null
}

const COLUMNS =
  'record_id, key, project, title, status_category, parent_record_id, parent_key, body'
const DEPTH = 6
const CHILDREN = 50
const MENTIONED = 12

const related = (row: Row): RelatedTask => ({
  key: row.key,
  recordId: row.record_id,
  title: row.title,
  statusCategory: row.status_category,
})

export function mentionedKeys(texts: readonly string[]): string[] {
  return [...new Set(texts.flatMap((text) => text.match(/\b[A-Z][A-Z0-9]+-\d+\b/g) ?? []))]
}

export function readTaskRelations(recordId: string): TaskRelations | null {
  const store = db()
  const byId = store.query<Row, [string]>(`SELECT ${COLUMNS} FROM task WHERE record_id = ?`)
  const byKey = store.query<Row, [string, string]>(
    `SELECT ${COLUMNS} FROM task WHERE project = ? AND key = ?`,
  )
  const task = byId.get(recordId)
  if (!task) return null
  const ancestors: Row[] = []
  const seen = new Set([task.record_id])
  let at: Row = task
  while (ancestors.length < DEPTH) {
    const parent = at.parent_record_id
      ? byId.get(at.parent_record_id)
      : at.parent_key
        ? byKey.get(at.project, at.parent_key)
        : null
    if (!parent || seen.has(parent.record_id)) break
    seen.add(parent.record_id)
    ancestors.unshift(parent)
    at = parent
  }
  const children = store
    .query<Row, [string, string, string, number]>(
      `SELECT ${COLUMNS} FROM task
       WHERE parent_record_id = ? OR (project = ? AND parent_key = ?)
       ORDER BY length(key), key LIMIT ?`,
    )
    .all(task.record_id, task.project, task.key, CHILDREN)
  const documents = store
    .query<{ body: string }, [string]>(
      `SELECT body FROM task_document
       WHERE task_record_id = ? AND title NOT LIKE 'attached-text:%'`,
    )
    .all(task.record_id)
  const shown = new Set([task.key, ...ancestors.map((r) => r.key), ...children.map((r) => r.key)])
  const mentioned = mentionedKeys([task.body ?? '', ...documents.map((row) => row.body)])
    .filter((key) => !shown.has(key))
    .flatMap((key) => byKey.get(task.project, key) ?? [])
    .slice(0, MENTIONED)
  return {
    ancestors: ancestors.map(related),
    current: related(task),
    children: children.map(related),
    mentioned: mentioned.map(related),
  }
}
