// concern: task document shape refusal
/** The refusal a task document write earns in a hub verb, judged over only the fields it changes. Knows the shape policy, the override pass and the command that rewrites the write; must not know a store or a surface. */
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import {
  isTaskDocumentType,
  refusedTaskDocument,
  TASK_DOCUMENT_TYPES,
  type TaskDocumentViolation,
  type TaskDocumentWrite,
  taskDocumentRefusal,
  taskDocumentTitle,
} from '../../shared/task-document-shape.ts'
import { withTaskWritingGuide } from '../../shared/task-writing-guide.ts'
import { refusalPass } from './refusal-pass-port.ts'

const ROLE_ARGUMENT = `--role <${TASK_DOCUMENT_TYPES.join('|')}>`

/** The arguments that give a set a type and the title that goes with it. */
const typeArguments = (role: string | null): string =>
  isTaskDocumentType(role)
    ? `--role ${role} --title ${taskDocumentTitle(role)}`
    : `${ROLE_ARGUMENT} --title <type>`

function assertShape(
  write: TaskDocumentWrite,
  command: (violation: TaskDocumentViolation) => string,
): void {
  const refused = refusedTaskDocument(write, (code, subject) => refusalPass().pass(code, subject))
  for (const { violation } of refused) {
    const refusal = taskDocumentRefusal(violation, command(violation), refusalPass())
    throw new Error(withTaskWritingGuide([refusal])[0])
  }
}

export function assertNewDocumentShape(
  key: string,
  input: { title: string; body?: string },
  role: string | null,
): void {
  assertShape(
    { title: input.title, role, titled: true, type: role, body: input.body ?? '' },
    () =>
      `${PLATFORM_SLUG} task doc put ${key} ${isTaskDocumentType(role) ? `--role ${role}` : ROLE_ARGUMENT} --body-file <path>`,
  )
}

/** A title or body sent unchanged is not judged, except that a new type judges the body it receives; a role, and the title under it, are judged whenever the write names one. */
export function assertChangedDocumentShape(
  before: { label: string; title: string; role: string | null; body: string; version: string },
  changes: { title?: string; body?: string; role?: string | null },
): void {
  const role = changes.role === undefined ? before.role : changes.role
  const retyped = isTaskDocumentType(role) && role !== before.role
  const changedBody = changes.body === before.body ? undefined : changes.body
  assertShape(
    {
      title: changes.title ?? before.title,
      role,
      titled:
        changes.role !== undefined ||
        (changes.title !== undefined && changes.title !== before.title),
      type: changes.role,
      body: retyped ? (changes.body ?? before.body) : changedBody,
    },
    (violation) =>
      `${PLATFORM_SLUG} task doc set ${before.label} ${violation.code === 'task.document-type' ? typeArguments(role) : `${retyped ? `${typeArguments(role)} ` : ''}--body-file <path>`} --version ${before.version}`,
  )
}
