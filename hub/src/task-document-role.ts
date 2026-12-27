import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { TASK_DOCUMENT_TYPES } from '../../shared/task-document-shape.ts'
import { formatTaskDocumentLabel } from './task-document-label.ts'

export const TASK_DOCUMENT_ROLES = [...TASK_DOCUMENT_TYPES, 'handoff'] as const
export type TaskDocumentRole = (typeof TASK_DOCUMENT_ROLES)[number]

export type DocumentRoleCandidate = {
  id: string
  number: number
  role: TaskDocumentRole | null
  title: string
  version: string
}

export function documentRole(value: string | null | undefined): TaskDocumentRole | null {
  if (value == null) return null
  if (!(TASK_DOCUMENT_ROLES as readonly string[]).includes(value)) {
    throw new Error(`invalid document role '${value}': expected ${TASK_DOCUMENT_ROLES.join('|')}`)
  }
  return value as TaskDocumentRole
}

/** The one answer to which of a task's documents holds a role. */
export function roleHolder<Document extends { id: string; role: string | null }>(
  documents: Document[],
  role: TaskDocumentRole,
  writtenDocumentId?: string,
): Document | undefined {
  return documents.find(
    (document) => document.role === role && document.id !== writtenDocumentId,
  )
}

export function documentRoleRefusal(
  documents: DocumentRoleCandidate[],
  taskKey: string,
  requestedRole: TaskDocumentRole,
  writtenDocumentId?: string,
): string | null {
  const holder = roleHolder(documents, requestedRole, writtenDocumentId)
  if (!holder) return null
  const label = formatTaskDocumentLabel(taskKey, holder.number)
  return `role '${requestedRole}' on task ${taskKey} is held by ${label} "${holder.title}"; edit that document with \`${PLATFORM_SLUG} task doc set ${label} --body-file <path> --version ${holder.version}\`, or give it another role with \`${PLATFORM_SLUG} task doc set ${label} --role <${TASK_DOCUMENT_TYPES.join('|')}> --title <type> --version ${holder.version}\` and retry`
}
