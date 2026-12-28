// concern: task document history
/** Owns which document writes keep the values they replace, the shape of a kept version and its paging cursor. Must not know a store or a surface. */
import { keepsPreviousVersions } from '../../shared/task-document-shape.ts'

export const TASK_DOCUMENT_VERSION_PAGE = 20

export type TaskDocumentVersion = {
  version: string
  role: string | null
  title: string
  body: string
  /** Who made the change that replaced this version; null when not known. */
  author: string | null
  replacedAt: string
}

export type TaskDocumentVersionPage = {
  versions: TaskDocumentVersion[]
  nextCursor: string | null
}

export type TaskDocumentVersionQuery = { cursor?: string; version?: string }

export type Replaceable = { role: string | null; title: string; body: string }

/** A write keeps the old values when a Requirements or Plan document loses its body, title or role. */
export function keepsPreviousVersion(current: Replaceable, next: Partial<Replaceable>): boolean {
  if (!keepsPreviousVersions(current.role)) return false
  return (['role', 'title', 'body'] as const).some(
    (field) => next[field] !== undefined && next[field] !== current[field],
  )
}

type CursorPosition = { at: string; id: string }

const versionCursor = (position: CursorPosition) => `${position.at}|${position.id}`

export function versionCursorPosition(cursor: string): CursorPosition {
  const [at, id, ...rest] = cursor.split('|')
  if (!at || !id || rest.length || Number.isNaN(Date.parse(at)))
    throw new Error(`invalid document version cursor '${cursor}'`)
  return { at, id }
}

export type TaskDocumentVersionRow = {
  id: string
  version: string
  role: string | null
  title: string
  body: string
  author: string | null
  /** Sortable text of the stored instant, at the store's own precision. */
  at: string
}

/** Turns one row more than a page, newest first, into the page and the cursor past it. */
export function versionPage(rows: TaskDocumentVersionRow[]): TaskDocumentVersionPage {
  const shown = rows.slice(0, TASK_DOCUMENT_VERSION_PAGE)
  const last = shown.at(-1)
  return {
    versions: shown.map((row) => ({
      version: row.version,
      role: row.role,
      title: row.title,
      body: row.body,
      author: row.author,
      replacedAt: new Date(row.at).toISOString(),
    })),
    nextCursor: rows.length > shown.length && last ? versionCursor(last) : null,
  }
}
