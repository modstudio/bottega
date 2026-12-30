// concern: task shape refusal
/** The refusal a task write earns when a title or description it touches breaks the shape. Knows the shape policy and the override pass; must not know a store or a surface. */
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import {
  refusedTaskShape,
  requirementsPlaceRule,
  TASK_TITLE_MAX,
  type TaskShapeViolation,
  taskShapeRefusal,
} from '../../shared/task-shape.ts'
import { withTaskWritingGuide } from '../../shared/task-writing-guide.ts'
import { refusalPass } from './refusal-pass-port.ts'
import { roleHolder } from './task-document-role.ts'
import type { TaskDocumentSummary } from './task-document-types.ts'

/** The command that rewrites the refused write, spelled for the verb the caller was using. */
export type TaskShapeCommand = (violation: TaskShapeViolation) => string

export const newTaskShapeCommand =
  (project: string): TaskShapeCommand =>
  () =>
    `${PLATFORM_SLUG} task new --project ${project} --title "<one line, at most ${TASK_TITLE_MAX} characters>" --body-file <path to markdown with '## Objective' and '## Acceptance criteria'>`

/** A hosted install also refuses a text replacement that names no revision. */
export const EXPECT_HINT = '[--expect <revision, on a hosted install>]'

export const setTaskShapeCommand =
  (key: string): TaskShapeCommand =>
  (violation) =>
    violation.code === 'task.title-shape'
      ? `${PLATFORM_SLUG} task set ${key} --title "<one line, at most ${TASK_TITLE_MAX} characters>" ${EXPECT_HINT}`
      : `${PLATFORM_SLUG} task set ${key} --body-file <path to markdown with '## Objective' and '## Acceptance criteria'> --force ${EXPECT_HINT}`

/** Refuses each broken rule in the touched fields, unless the override entry passes its code; returns the codes passed. */
export function assertTaskShape(
  write: { title?: string; body?: string | null },
  command: TaskShapeCommand,
): string[] {
  const passed: string[] = []
  const refused = refusedTaskShape(write, (code, subject) => {
    const allowed = refusalPass().pass(code, subject)
    if (allowed) passed.push(code)
    return allowed
  })
  for (const { violation } of refused) {
    const refusal = taskShapeRefusal(violation, command(violation), refusalPass())
    throw new Error(withTaskWritingGuide([refusal])[0])
  }
  return passed
}

/** Refuses a written description that would give the task's requirements a second home. */
export function assertDescriptionRequirementsPlace(
  key: string,
  body: string | undefined,
  documents: TaskDocumentSummary[],
): void {
  if (body === undefined) return
  const document = roleHolder(documents, 'requirements')
  if (!document) return
  const rule = requirementsPlaceRule(body, true)
  if (!rule) return
  const violation = { code: 'task.description-shape' as const, rule }
  if (refusalPass().pass(violation.code, { kind: 'title', id: rule })) return
  // The description goes first: the document write is refused while the stored one holds the section.
  const fix = `first put the section's text in a file with the text of ${document.label} (\`${PLATFORM_SLUG} task doc show ${document.label}\`); then write the description without the section: \`${PLATFORM_SLUG} task set ${key} --body-file <path to the description without '## Requirements'> --force ${EXPECT_HINT}\`; then write the document: \`${PLATFORM_SLUG} task doc set ${document.label} --body-file <path to that file> --version <version>\``
  throw new Error(withTaskWritingGuide([taskShapeRefusal(violation, fix, refusalPass())])[0])
}
