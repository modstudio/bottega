// concern: task shape refusal
/** The refusal a task write earns when a title or description it touches breaks the shape. Knows the shape policy and the override pass; must not know a store or a surface. */
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import {
  refusedTaskShape,
  TASK_TITLE_MAX,
  type TaskShapeViolation,
  taskShapeRefusal,
} from '../../shared/task-shape.ts'
import { withTaskWritingGuide } from '../../shared/task-writing-guide.ts'
import { refusalPass } from './refusal-pass-port.ts'

/** The command that rewrites the refused write, spelled for the verb the caller was using. */
export type TaskShapeCommand = (violation: TaskShapeViolation) => string

export const newTaskShapeCommand =
  (project: string): TaskShapeCommand =>
  () =>
    `${PLATFORM_SLUG} task new --project ${project} --title "<one line, at most ${TASK_TITLE_MAX} characters>" --body-file <path to markdown with '## Objective' and '## Acceptance criteria'>`

/** A hosted install also refuses a text replacement that names no revision. */
const EXPECT_HINT = '[--expect <revision, on a hosted install>]'

export const setTaskShapeCommand =
  (key: string): TaskShapeCommand =>
  (violation) =>
    violation.code === 'task.title-shape'
      ? `${PLATFORM_SLUG} task set ${key} --title "<one line, at most ${TASK_TITLE_MAX} characters>" ${EXPECT_HINT}`
      : `${PLATFORM_SLUG} task set ${key} --body-file <path to markdown with '## Objective' and '## Acceptance criteria'> --force ${EXPECT_HINT}`

/** Refuses each broken rule in the touched fields, unless the override entry passes its code. */
export function assertTaskShape(
  write: { title?: string; body?: string | null },
  command: TaskShapeCommand,
): void {
  const refused = refusedTaskShape(write, (code, subject) => refusalPass().pass(code, subject))
  for (const { violation } of refused) {
    const refusal = taskShapeRefusal(violation, command(violation), refusalPass())
    throw new Error(withTaskWritingGuide([refusal])[0])
  }
}
