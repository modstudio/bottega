// concern: task writing guide
/** The guide a writer reads before writing a task. Pure; its limits, section names, required marks and document types with their caps and suggested sections are the ones the shape checks hold, and only the one-line section hints are its own. */
import { taskDocumentShapeLines } from './task-document-shape.ts'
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
  Requirements: 'short rules the work must satisfy, else the Requirements document; never both',
  'Acceptance criteria': 'checks that pass or fail',
  'Out of scope': 'what someone might assume is included',
  Context: 'why now, who asked, links to start from',
}

const count = (value: number): string => value.toLocaleString('en-US')

export function taskWritingGuide(): string {
  const width = Math.max(...SECTIONS.map((name) => name.length))
  const sections = SECTIONS.map((name) => {
    const required = REQUIRED_SECTIONS.includes(name) ? ' (required)' : ''
    return `  ## ${name.padEnd(width)}  ${SECTION_HINTS[name]}${required}`
  })
  return [
    'Writing a task',
    `Title (max ${count(TASK_TITLE_MAX)}): the outcome, in one line. No history, no detail.`,
    `Description (max ${count(TASK_DESCRIPTION_MAX)}), these sections in this order:`,
    ...sections,
    `A description may also carry '## ${STATUS_SECTION}' once, anywhere: an epic’s short “where we are” (max ${count(STATUS_SECTION_MAX)}), with detail in the hand-off (resume) document.`,
    'Longer material goes in a document, written before or with the task; one of each type, and its sections are suggestions:',
    ...taskDocumentShapeLines(),
    `Comment (max ${count(TASK_COMMENT_MAX)}): one event with pointers. Progress is not a document.`,
  ].join('\n')
}

/** Title and description refusals of one write, the last followed by the guide, so it is read once. */
export function withTaskWritingGuide(refusals: readonly string[]): string[] {
  return refusals.map((refusal, index) =>
    index === refusals.length - 1 ? `${refusal}\n\n${taskWritingGuide()}` : refusal,
  )
}
