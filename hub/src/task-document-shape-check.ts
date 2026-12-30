// concern: task document shape refusal
/** The refusal a task document write earns in a hub verb, judged over the fields it changes and, for a Requirements document, the task's stored description. Knows the document and task shape policies, the override pass and the command that rewrites the write; must not know a store or a surface. */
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
import { requirementsPlaceRule } from '../../shared/task-shape.ts'
import { withTaskWritingGuide } from '../../shared/task-writing-guide.ts'
import { refusalPass } from './refusal-pass-port.ts'
import { EXPECT_HINT } from './task-shape-check.ts'

const ROLE_ARGUMENT = `--role <${TASK_DOCUMENT_TYPES.join('|')}>`

/** The arguments that give a set a type and the title that goes with it. */
const typeArguments = (role: string | null): string =>
  isTaskDocumentType(role)
    ? `--role ${role} --title ${taskDocumentTitle(role)}`
    : `${ROLE_ARGUMENT} --title <type>`

function assertShape(
  write: TaskDocumentWrite,
  command: (violation: TaskDocumentViolation) => string,
): string[] {
  const passed: string[] = []
  const refused = refusedTaskDocument(write, (code, subject) => {
    const allowed = refusalPass().pass(code, subject)
    if (allowed) passed.push(code)
    return allowed
  })
  for (const { violation } of refused) {
    const refusal = taskDocumentRefusal(violation, command(violation), refusalPass())
    throw new Error(withTaskWritingGuide([refusal])[0])
  }
  return passed
}

/** What a new document writes. */
export function newDocumentWrite(
  input: { title: string; body?: string },
  role: string | null,
): TaskDocumentWrite {
  return { title: input.title, role, titled: true, type: role, body: input.body ?? '' }
}

export function assertNewDocumentShape(
  key: string,
  input: { title: string; body?: string },
  role: string | null,
): string[] {
  return assertShape(
    newDocumentWrite(input, role),
    () =>
      `${PLATFORM_SLUG} task doc put ${key} ${isTaskDocumentType(role) ? `--role ${role}` : ROLE_ARGUMENT} --body-file <path>`,
  )
}

type DocumentText = { title: string; role: string | null; body: string }
type DocumentTextChanges = { title?: string; body?: string; role?: string | null }

/** A title or body sent unchanged is not judged, except that a new type judges the body it receives; a role, and the title under it, are judged whenever the write names one. */
export function changedDocumentWrite(
  before: DocumentText,
  changes: DocumentTextChanges,
): TaskDocumentWrite {
  const role = changes.role === undefined ? before.role : changes.role
  const retyped = isTaskDocumentType(role) && role !== before.role
  const changedBody = changes.body === before.body ? undefined : changes.body
  return {
    title: changes.title ?? before.title,
    role,
    titled:
      changes.role !== undefined || (changes.title !== undefined && changes.title !== before.title),
    type: changes.role,
    body: retyped ? (changes.body ?? before.body) : changedBody,
  }
}

export function assertChangedDocumentShape(
  before: DocumentText & { label: string; version: string },
  changes: DocumentTextChanges,
): string[] {
  const role = changes.role === undefined ? before.role : changes.role
  const retyped = isTaskDocumentType(role) && role !== before.role
  return assertShape(
    changedDocumentWrite(before, changes),
    (violation) =>
      `${PLATFORM_SLUG} task doc set ${before.label} ${violation.code === 'task.document-type' ? typeArguments(role) : `${retyped ? `${typeArguments(role)} ` : ''}--body-file <path>`} --version ${before.version}`,
  )
}

function assertRequirementsPlace(
  key: string,
  description: string | null,
  command: string,
): string[] {
  const rule = requirementsPlaceRule(description, true)
  if (!rule) return []
  const violation = { code: 'task.document-shape' as const, rule }
  if (refusalPass().pass(violation.code, { kind: 'title', id: rule })) return [violation.code]
  const fix = `first put the section's text in the document file, with the text the document keeps; then rewrite the description without the section: \`${PLATFORM_SLUG} task set ${key} --body-file <path to the description without '## Requirements'> --force ${EXPECT_HINT}\`; then run the write again: \`${command}\``
  throw new Error(withTaskWritingGuide([taskDocumentRefusal(violation, fix, refusalPass())])[0])
}

/** Refuses creating a Requirements document while the description still holds the section. */
export function assertNewRequirementsPlace(
  key: string,
  role: string | null,
  description: string | null,
): string[] {
  if (role !== 'requirements') return []
  return assertRequirementsPlace(
    key,
    description,
    `${PLATFORM_SLUG} task doc put ${key} --role requirements --body-file <path>`,
  )
}

/** Refuses a new body for, or a retype into, a Requirements document while the description holds the section. */
export function assertChangedRequirementsPlace(
  before: {
    label: string
    task_key: string
    role: string | null
    body: string
    version: string
  },
  changes: { body?: string; role?: string | null },
  description: string | null,
): string[] {
  const role = changes.role === undefined ? before.role : changes.role
  if (role !== 'requirements') return []
  const retyped = role !== before.role
  if (!retyped && (changes.body === undefined || changes.body === before.body)) return []
  return assertRequirementsPlace(
    before.task_key,
    description,
    `${PLATFORM_SLUG} task doc set ${before.label} ${retyped ? `${typeArguments(role)} ` : ''}--body-file <path> --version ${before.version}`,
  )
}
