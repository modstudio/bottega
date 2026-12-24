// concern: task shape refusal
/** The refusal a task write earns when a title or description it touches breaks the shape. Knows the shape policy and the override pass; must not know a store or a surface. */
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { refusal, renderRefusal } from '../../shared/refusal.ts'
import {
  TASK_TITLE_MAX,
  type TaskShapeViolation,
  taskShapeViolations,
} from '../../shared/task-shape.ts'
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
  for (const violation of taskShapeViolations(write)) {
    const subject = { kind: 'title', id: write.title ?? violation.rule }
    if (refusalPass().pass(violation.code, subject)) continue
    throw new Error(
      renderRefusal(
        violation.code === 'task.title-shape'
          ? refusal('task.title-shape', `refusing the task write: ${violation.rule}`, [
              { kind: 'edit', text: command(violation) },
              refusalPass().remedy('task.title-shape'),
            ])
          : refusal('task.description-shape', `refusing the task write: ${violation.rule}`, [
              { kind: 'edit', text: command(violation) },
              refusalPass().remedy('task.description-shape'),
            ]),
      ),
    )
  }
}
