// concern: task document shape measure
/** Counts and lists the documents outside the four types, by class. Pure over document rows; reads no store. */
import { isTaskDocumentType } from '../../shared/task-document-shape.ts'
import { FILED_ISSUE_REPORT_TITLE } from '../../shared/task-shape.ts'
import { formatTaskDocumentLabel } from './task-document-label.ts'
import type { TaskDocumentRecord } from './task-document-types.ts'

const CLASS_REASONS = {
  'step copy': 'no type, and an attached-text: title: a workflow step stored this copy of its text',
  'filed issue report': "the system's document holding the full report of a filed issue",
  handoff: 'an earlier handoff document; a new handoff is stored context, not a document',
  untyped: 'written with no type, so it is not requirements, plan, research or acceptance',
} as const

type DocumentClass = keyof typeof CLASS_REASONS
const CLASSES = Object.keys(CLASS_REASONS) as DocumentClass[]

type OutsideDocument = {
  id: string
  project: string
  task_key: string
  label: string
  title: string
  role: string | null
  class: DocumentClass
  reason: string
}

export type TaskDocumentShapeReport = {
  /** Every live document read, typed ones included. */
  documents: number
  counts: Record<DocumentClass, number>
  outside: OutsideDocument[]
}

function documentClass({ role, title }: TaskDocumentRecord): DocumentClass {
  if (role === null && title.startsWith('attached-text:')) return 'step copy'
  if (title.trim() === FILED_ISSUE_REPORT_TITLE) return 'filed issue report'
  return role === 'handoff' ? 'handoff' : 'untyped'
}

export function measureTaskDocumentShape(
  documents: readonly TaskDocumentRecord[],
): TaskDocumentShapeReport {
  const outside = documents
    .filter((document) => !isTaskDocumentType(document.role))
    .map((document) => {
      const found = documentClass(document)
      return {
        id: document.id,
        project: document.project,
        task_key: document.task_key,
        label:
          document.number === null
            ? document.id
            : formatTaskDocumentLabel(document.task_key, document.number),
        title: document.title,
        role: document.role,
        class: found,
        reason: CLASS_REASONS[found],
      }
    })
  const counts = Object.fromEntries(
    CLASSES.map((name) => [name, outside.filter((document) => document.class === name).length]),
  ) as Record<DocumentClass, number>
  return { documents: documents.length, counts, outside }
}

export function formatTaskDocumentShapeReport(report: TaskDocumentShapeReport): string {
  return [
    `${report.outside.length} of ${report.documents} documents are outside the four types`,
    ...CLASSES.map((name) => `  ${name.padEnd(20)} ${report.counts[name]}`),
    ...CLASSES.filter((name) => report.counts[name]).flatMap((name) => [
      `${name}: ${CLASS_REASONS[name]}`,
      ...report.outside
        .filter((document) => document.class === name)
        .map((document) => `  ${document.label}  ${document.project}  ${document.title}`),
    ]),
  ].join('\n')
}
