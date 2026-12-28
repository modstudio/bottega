// concern: task writing guide
/** The guide a writer reads before writing a task. Pure; its limits, section names, required marks and document type names are the ones the shape checks enforce, and only the one-line hints are its own. */
import { TASK_DOCUMENT_TYPES, taskDocumentTitle } from './task-document-shape.ts'
import {
  REQUIRED_SECTIONS,
  SECTIONS,
  STATUS_SECTION,
  STATUS_SECTION_MAX,
  TASK_DESCRIPTION_MAX,
  TASK_TITLE_MAX,
} from './task-shape.ts'
import { TASK_COMMENT_MAX } from './write-shape.ts'

const SECTION_HINTS: Record<(typeof SECTIONS)[number], string> = {
  Objective: 'what will be true when done, 1-3 sentences',
  Requirements: 'rules the work must satisfy',
  'Acceptance criteria': 'checks that pass or fail',
  'Out of scope': 'what someone might assume is included',
  Context: 'why now, who asked, links to start from',
}

/** A type with no hint is not one a writer is pointed to for long material. */
const DOCUMENT_HINTS: Partial<Record<(typeof TASK_DOCUMENT_TYPES)[number], string>> = {
  requirements: 'specs, exact text',
  plan: 'approach, design',
  research: 'findings, evidence',
}

const count = (value: number): string => value.toLocaleString('en-US')

export function taskWritingGuide(): string {
  const width = Math.max(...SECTIONS.map((name) => name.length))
  const sections = SECTIONS.map((name) => {
    const required = REQUIRED_SECTIONS.includes(name) ? ' (required)' : ''
    return `  ## ${name.padEnd(width)}  ${SECTION_HINTS[name]}${required}`
  })
  const documents = TASK_DOCUMENT_TYPES.flatMap((type) => {
    const hint = DOCUMENT_HINTS[type]
    return hint ? [`${taskDocumentTitle(type)} (${hint})`] : []
  })
  return [
    'Writing a task',
    `Title (max ${count(TASK_TITLE_MAX)}): the outcome, in one line. No history, no detail.`,
    `Description (max ${count(TASK_DESCRIPTION_MAX)}), these sections in this order:`,
    ...sections,
    `A description may also carry '## ${STATUS_SECTION}' once, anywhere: an epic’s short “where we are” (max ${count(STATUS_SECTION_MAX)}), with detail in the hand-off (resume) document.`,
    'Longer material goes in a document, written before or with the task:',
    `  ${documents.join(', ')}`,
    `Comment (max ${count(TASK_COMMENT_MAX)}): one event with pointers. Decisions and progress are not documents.`,
  ].join('\n')
}

/** Title and description refusals of one write, the last followed by the guide, so it is read once. */
export function withTaskWritingGuide(refusals: readonly string[]): string[] {
  return refusals.map((refusal, index) =>
    index === refusals.length - 1 ? `${refusal}\n\n${taskWritingGuide()}` : refusal,
  )
}
