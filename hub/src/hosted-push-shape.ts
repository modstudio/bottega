// concern: hosted push shape
/** Which text a pushed change would alter against the stored row, and the refusal that text earns. Reads no store: the push handlers gather the rows and apply the ruling. */
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import {
  changedDocumentWrite,
  newDocumentWrite,
  type TaskDocumentWrite,
  taskDocumentViolations,
} from '../../shared/task-document-shape.ts'
import {
  requirementsPlaceRule,
  type TaskShapeViolation,
  taskShapeViolations,
} from '../../shared/task-shape.ts'
import { isFinishedTaskStatus } from '../../shared/tracker-status-category.ts'
import { TASK_COMMENT_MAX, taskCommentRule } from '../../shared/write-shape.ts'
import { hostedRequirementsPlace, judgedHostedWrite } from './hosted-write-shape.ts'
import type { PushedComment, PushedDocument, PushedTask } from './push-contract.ts'
import { formatTaskDocumentLabel } from './task-document-label.ts'
import { roleHolder } from './task-document-role.ts'
import { changedDocumentCommand } from './task-document-shape-check.ts'
import { descriptionRequirementsFix, setTaskShapeCommand } from './task-shape-check.ts'

/** What the push reads of the task a comment or document belongs to. */
export type ParentTask = { status_category: string | null; body: string | null }

type Pass = { passedRefusals?: string[] }

/** The title and description a task change alters; null where the task is not judged. */
function alteredTaskText(
  stored: PushedTask | null,
  values: Partial<PushedTask>,
): { next: PushedTask; title?: string; body?: string | null } | null {
  const next = { ...stored, ...values } as PushedTask
  // A tracker's task is another person's writing.
  if ((stored ?? next).source === 'mcp' || next.deleted_at) return null
  // A finished task's text is history, so nothing written on it is judged.
  if ([stored?.status_category, next.status_category].some(isFinishedTaskStatus)) return null
  return {
    next,
    ...(!stored || next.title !== stored.title ? { title: next.title ?? '' } : {}),
    ...(!stored || next.body !== stored.body ? { body: next.body ?? null } : {}),
  }
}

export async function judgePushedTask(
  stored: PushedTask | null,
  values: Partial<PushedTask>,
  { passedRefusals }: Pass,
  typedDocuments: () => Promise<Array<{ id: string; number: number; role: string | null }>>,
): Promise<void> {
  const altered = alteredTaskText(stored, values)
  if (!altered) return
  const { next, ...written } = altered
  judgedHostedWrite(
    { ...written, passedRefusals },
    'task',
    () => taskShapeViolations(written),
    (violation) =>
      `rewrite it with \`${setTaskShapeCommand(next.key)(violation as TaskShapeViolation)}\``,
    { title: 'task.title-shape', body: 'task.description-shape' },
  )
  // Only a description that newly takes the section on can create the second home.
  const rule = requirementsPlaceRule(written.body, true)
  if (!rule || requirementsPlaceRule(stored?.body, true)) return
  const holder = roleHolder(await typedDocuments(), 'requirements')
  if (!holder) return
  judgedHostedWrite(
    { passedRefusals },
    'task',
    () => [{ code: 'task.description-shape', rule }],
    descriptionRequirementsFix(next.key, formatTaskDocumentLabel(next.key, holder.number)),
  )
}

/** A new comment or a changed body; a deletion is not judged. */
export function judgePushedComment(
  stored: { body: string } | null,
  row: PushedComment,
  task: ParentTask,
  passedRefusals: string[] | undefined,
): void {
  if (isFinishedTaskStatus(task.status_category) || row.deleted_at || stored?.body === row.body)
    return
  judgedHostedWrite(
    { body: row.body, passedRefusals },
    'comment',
    () => {
      const rule = taskCommentRule(row.body)
      return rule ? [{ code: 'task.comment-shape', rule }] : []
    },
    `send one event with pointers: \`${PLATFORM_SLUG} task comment ${row.task_key} "<at most ${TASK_COMMENT_MAX} characters>"\``,
    { body: 'task.comment-shape' },
  )
}

/** The fields of a stored document a change alters; unchanged legacy text is left alone. */
function alteredDocumentFields(stored: PushedDocument, values: Partial<PushedDocument>) {
  const altered = <Field extends 'title' | 'body' | 'role'>(field: Field) =>
    values[field] === undefined || values[field] === stored[field]
      ? {}
      : { [field]: values[field] as PushedDocument[Field] }
  return { ...altered('title'), ...altered('body'), ...altered('role') } as {
    title?: string
    body?: string
    role?: string | null
  }
}

const storedDocumentCommand = (
  stored: PushedDocument,
  write: TaskDocumentWrite,
  code: string,
): string =>
  changedDocumentCommand(
    // A live document always has a number; the record's constraint holds it.
    { label: formatTaskDocumentLabel(stored.task_key, stored.number!), version: stored.version },
    write,
    code,
  )

export function judgePushedDocument(
  stored: PushedDocument | null,
  values: Partial<PushedDocument>,
  task: ParentTask,
  { passedRefusals }: Pass,
): void {
  const next = { ...stored, ...values } as PushedDocument
  if (isFinishedTaskStatus(task.status_category) || next.deleted_at) return
  const changes = stored ? alteredDocumentFields(stored, values) : next
  const write = stored ? changedDocumentWrite(stored, changes) : newDocumentWrite(next, next.role)
  const key = next.task_key
  judgedHostedWrite(
    { title: changes.title, body: changes.body, passedRefusals },
    'task document',
    () => taskDocumentViolations(write),
    ({ code }) =>
      stored
        ? `rewrite it with \`${storedDocumentCommand(stored, write, code)}\``
        : `write a typed document with \`${PLATFORM_SLUG} task doc put ${key} --role <type> --body-file <path>\``,
    { title: 'task.document-type', body: 'task.document-shape' },
  )
  // Only a document that newly becomes the Requirements one can create the second home.
  if (next.role !== 'requirements' || stored?.role === 'requirements') return
  const again = stored ? storedDocumentCommand(stored, write, 'task.document-shape') : undefined
  hostedRequirementsPlace({ role: next.role, passedRefusals }, key, again)(task.body)
}
