// concern: task presentation
/** Owns the stable text rendering shared by local and confined task reads. */

import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { groupTaskDocuments } from '../../shared/task-document-shape.ts'
import type { TaskDocumentVersion, TaskDocumentVersionPage } from './task-document-revision.ts'
import type { TaskDocument, TaskDocumentSummary } from './task-document-types.ts'
import type { TaskRow } from './task-row.ts'
import type { TaskComment } from './task-types.ts'

export type ShownTask = {
  task: TaskRow
  comments: TaskComment[]
  documents: TaskDocumentSummary[]
}

export function printTaskRow(row: TaskRow): void {
  console.log(
    `${row.key.padEnd(10)} ${(row.status_category ?? '').padEnd(8)} ` +
      `${row.project.padEnd(12)} ${row.title ?? ''}`,
  )
}

function printDocumentGroup(heading: string, documents: TaskDocumentSummary[]): void {
  if (!documents.length) return
  console.log(`\n${heading}:`)
  for (const document of documents) {
    const role = document.role ? ` [${document.role}]` : ''
    console.log(
      `  ${document.label}${role}  ${document.title} (updated ${document.updated_at.slice(0, 10)}) — ${PLATFORM_SLUG} task doc show ${document.label}`,
    )
  }
}

export function printShownTask(shown: ShownTask): void {
  printTaskRow(shown.task)
  if (shown.task.revision !== undefined) console.log(`revision: ${shown.task.revision}`)
  if (shown.task.retired_reason) console.log(`retired: ${shown.task.retired_reason}`)
  if (shown.task.parent_key) console.log(`parent: ${shown.task.parent_key}`)
  if (shown.task.body) console.log(`\n${shown.task.body}`)
  const { typed, older } = groupTaskDocuments(shown.documents)
  printDocumentGroup('documents', typed)
  printDocumentGroup('older documents', older)
  for (const comment of shown.comments)
    console.log(
      `\n${comment.id}  ${comment.created_at}  ${comment.actor_name ?? 'unknown'}${comment.revision === undefined ? '' : `  revision ${comment.revision}`}\n${comment.body}`,
    )
}

export function printTaskDocumentVersions(label: string, page: TaskDocumentVersionPage): void {
  if (!page.versions.length) console.log('no previous versions')
  for (const item of page.versions)
    console.log(`${item.version}  ${item.replacedAt}  ${item.author ?? 'unknown'}  ${item.title}`)
  if (page.nextCursor)
    console.log(`older: ${PLATFORM_SLUG} task doc versions ${label} --cursor '${page.nextCursor}'`)
}

export function printPreviousTaskDocument(item: TaskDocument, previous: TaskDocumentVersion): void {
  console.log(
    `${item.label}  ${item.task_key}${previous.role ? ` [${previous.role}]` : ''}  ${previous.title}`,
  )
  console.log(`version: ${previous.version}`)
  console.log(`replaced: ${previous.replacedAt} by ${previous.author ?? 'unknown'}`)
  if (previous.body) console.log(`\n${previous.body}`)
}

export function printShownTaskDocument(item: TaskDocument): void {
  console.log(`${item.label}  ${item.task_key}${item.role ? ` [${item.role}]` : ''}  ${item.title}`)
  console.log(`version: ${item.version}`)
  if (item.body) console.log(`\n${item.body}`)
}
