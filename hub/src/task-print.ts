// concern: task presentation
/** Owns the stable text rendering shared by local and confined task reads. */

import { PLATFORM_SLUG } from '../../shared/brand.ts'
import {
  CONTEXT_ITEM_LABELS,
  type ContextItemKind,
  survivesBulkRemoval,
} from '../../shared/context-item-vocabulary.ts'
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

type ShownStateItem = { kind: ContextItemKind; body: string; updatedAt: string }

const SHOWN_COMMENTS = 5

function printStateGroup(heading: string, items: readonly ShownStateItem[], note?: string): void {
  if (!items.length) return
  console.log(`\n${heading}:`)
  if (note) console.log(note)
  for (const item of items)
    console.log(
      `  ${CONTEXT_ITEM_LABELS[item.kind]}  ${item.updatedAt}\n    ${item.body.replaceAll('\n', '\n    ')}`,
    )
}

/** `null` is a failed read, which must not look like a task with nothing recorded. */
function printTaskState(key: string, items: readonly ShownStateItem[] | null): void {
  if (!items) {
    console.log(
      `\nDecisions and working state could not be read; run \`${PLATFORM_SLUG} agent context show --task ${key}\` to see why`,
    )
    return
  }
  const newest = [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  printStateGroup('Decisions', newest.filter(survivesBulkRemoval))
  printStateGroup(
    'Working state',
    newest.filter((item) => !survivesBulkRemoval(item)),
    'Temporary. Cleared when the task closes.',
  )
}

function printComments(key: string, comments: readonly TaskComment[], all: boolean): void {
  const shown = all ? comments : comments.slice(-SHOWN_COMMENTS)
  const hidden = comments.length - shown.length
  if (hidden)
    console.log(
      `\n${hidden} older ${hidden === 1 ? 'comment' : 'comments'} hidden; print all with \`${PLATFORM_SLUG} task show ${key} --all-comments\``,
    )
  for (const comment of shown)
    console.log(
      `\n${comment.id}  ${comment.created_at}  ${comment.actor_name ?? 'unknown'}${comment.revision === undefined ? '' : `  revision ${comment.revision}`}\n${comment.body}`,
    )
}

/** A confined read passes no `view`: it has no task state to show and prints every comment. */
export function printShownTask(
  shown: ShownTask,
  view?: { state: readonly ShownStateItem[] | null; allComments: boolean },
): void {
  printTaskRow(shown.task)
  if (shown.task.revision !== undefined) console.log(`revision: ${shown.task.revision}`)
  if (shown.task.retired_reason) console.log(`retired: ${shown.task.retired_reason}`)
  if (shown.task.parent_key) console.log(`parent: ${shown.task.parent_key}`)
  if (shown.task.body) console.log(`\n${shown.task.body}`)
  const { typed, older } = groupTaskDocuments(shown.documents)
  printDocumentGroup('documents', typed)
  printDocumentGroup('older documents', older)
  if (view) printTaskState(shown.task.key, view.state)
  printComments(shown.task.key, shown.comments, view?.allComments ?? true)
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
