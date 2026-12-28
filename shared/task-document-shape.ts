// concern: task document shape
/** The one policy for a task document: its types, its length, the sections it may not hold, which documents are exempt and how each break is refused, and the one grouping a listing shows. Pure; knows no store or verb, and reaches the override only through the port a caller passes. */
import { PLATFORM_SLUG } from './brand.ts'
import { refusal, renderRefusal } from './refusal.ts'
import {
  FILED_ISSUE_REPORT_TITLE,
  LONG_MATERIAL_GUIDANCE,
  levelTwoHeadingKeys,
  STATUS_SECTION,
} from './task-shape.ts'

export const TASK_DOCUMENT_MAX = 20_000
/** The types a person or agent writes, as Bottega roles. */
export const TASK_DOCUMENT_TYPES = ['requirements', 'plan', 'research', 'acceptance'] as const
type TaskDocumentType = (typeof TASK_DOCUMENT_TYPES)[number]
export const isTaskDocumentType = (role: unknown): role is TaskDocumentType =>
  (TASK_DOCUMENT_TYPES as readonly unknown[]).includes(role)
/** Only a Requirements or Plan document keeps previous versions. */
export const keepsPreviousVersions = (role: string | null): boolean =>
  role === 'requirements' || role === 'plan'
/**
 * The one grouping every surface shows: the typed documents in type order, then every other
 * document in the order given.
 */
export function groupTaskDocuments<T extends { role: string | null }>(
  documents: readonly T[],
): { typed: T[]; older: T[] } {
  const typed = TASK_DOCUMENT_TYPES.flatMap((type) =>
    documents.filter((document) => document.role === type),
  )
  return { typed, older: documents.filter((document) => !isTaskDocumentType(document.role)) }
}
/** The one title a document of this type has. */
export const taskDocumentTitle = (type: TaskDocumentType): string =>
  `${type[0]!.toUpperCase()}${type.slice(1)}`
const TYPES: readonly string[] = TASK_DOCUMENT_TYPES.map(taskDocumentTitle)
/** Sections a task description owns. */
const DESCRIPTION_SECTIONS = ['Objective', 'Acceptance criteria', 'Out of scope', STATUS_SECTION]
/** Sections stored context, rulings and comments own. */
const RECORD_SECTIONS = [
  'Status',
  'Current state',
  'Progress',
  'Next steps',
  'Decisions',
  'Handoff',
]
const FORBIDDEN = [...DESCRIPTION_SECTIONS, ...RECORD_SECTIONS]
/** A tracker title may lead with its task key, as workflow steps name documents. */
const KEY_PREFIX = /^[A-Z][A-Z0-9]*-\d+ /

/** The rules as the write verbs state them in their help. */
export const TASK_DOCUMENT_RULES = [
  'Document rules:',
  '  A document has one type, set by --role: requirements, plan, research or acceptance; one of each per task.',
  `  A typed document is titled by its type (${TYPES.join(', ')}); '${PLATFORM_SLUG} task doc put' writes it.`,
  `  The body is at most ${TASK_DOCUMENT_MAX} characters.`,
  `  No level-2 heading named ${FORBIDDEN.join(', ')}.`,
  `  A handoff is no document: write it with '${PLATFORM_SLUG} agent context set --kind handoff'.`,
  `  Earlier handoff documents and the '${FILED_ISSUE_REPORT_TITLE}' document are the system's and are not judged.`,
  `  For long material, ${LONG_MATERIAL_GUIDANCE}.`,
].join('\n')

export type TaskDocumentCode = 'task.document-type' | 'task.document-shape'
export type TaskDocumentViolation = { code: TaskDocumentCode; rule: string }

export type TaskDocumentWrite = {
  /** The title the document has after the write, when the caller knows it. */
  title?: string
  /** The role the document has after the write, when the caller knows it. */
  role?: string | null
  /** True when the write sets the title or the role, so the two must agree. */
  titled?: boolean
  /** The type this write sets: a role, or a tracker's title. Undefined when not touched. */
  type?: string | null
  /** A tracker tool's own `type` argument, which may not name another type than `type`. */
  declaredType?: unknown
  /** The body this write changes. */
  body?: string
}

function typeRule({ type, declaredType }: TaskDocumentWrite): string | null {
  if (type === undefined) return null
  const key = type?.replace(KEY_PREFIX, '').toLowerCase()
  if (!TYPES.some((name) => name.toLowerCase() === key))
    return `a document has a type: ${TYPES.join(', ')}`
  if ((declaredType === 'requirements' || declaredType === 'plan') && declaredType !== key)
    return `the type argument '${declaredType}' names another type than '${type}'`
  return null
}

/** A tracker write names no role, so only a Bottega document is held to its type's title. */
function titleRule({ titled, role, title }: TaskDocumentWrite): string | null {
  if (!titled || !isTaskDocumentType(role) || title === taskDocumentTitle(role)) return null
  return `the ${role} document is titled '${taskDocumentTitle(role)}'`
}

function bodyRule(body: string | undefined): string | null {
  if (body === undefined) return null
  if (body.length > TASK_DOCUMENT_MAX)
    return `a document is at most ${TASK_DOCUMENT_MAX} characters (this one has ${body.length})`
  const keys = levelTwoHeadingKeys(body)
  const found = FORBIDDEN.find((name) => keys.includes(name.toLowerCase()))
  if (!found) return null
  const owner = DESCRIPTION_SECTIONS.includes(found)
    ? 'the task description'
    : 'stored context, rulings and comments'
  return `a document has no '## ${found}' section; that belongs to ${owner}`
}

function systemDocument({ role, title = '' }: TaskDocumentWrite): boolean {
  const name = title.trim()
  return role === 'handoff' || name === FILED_ISSUE_REPORT_TITLE
}

/** Every rule broken by the fields a write touches; the system's documents break none, though no typed document takes their title. */
export function taskDocumentViolations(write: TaskDocumentWrite): TaskDocumentViolation[] {
  const system = systemDocument(write)
  const type = titleRule(write) ?? (system ? null : typeRule(write))
  const body = system ? null : bodyRule(write.body)
  return [
    ...(type ? [{ code: 'task.document-type' as const, rule: type }] : []),
    ...(body ? [{ code: 'task.document-shape' as const, rule: body }] : []),
  ]
}

type TaskDocumentSubject = { kind: string; id: string }

/** Each broken rule no override passes, lazily, with the subject a pass is recorded for. */
export function* refusedTaskDocument(
  write: TaskDocumentWrite,
  pass: (code: TaskDocumentCode, subject: TaskDocumentSubject) => boolean,
): Generator<{ violation: TaskDocumentViolation; subject: TaskDocumentSubject }> {
  for (const violation of taskDocumentViolations(write)) {
    const subject = { kind: 'title', id: write.title ?? violation.rule }
    if (!pass(violation.code, subject)) yield { violation, subject }
  }
}

/** A pass port's remedy is always an edit; restating it inline lets the remedy checks read it. */
const overrideRemedy = (text: string) => ({ kind: 'edit' as const, text })

/** The refusal a broken rule earns: how to fix the write, where long material goes, how to pass. */
export function taskDocumentRefusal(
  violation: TaskDocumentViolation,
  fix: string,
  pass: { remedy(code: TaskDocumentCode): { kind: 'edit'; text: string } },
): string {
  const condition = `refusing the task document write: ${violation.rule}`
  const guidance = { kind: 'edit' as const, text: LONG_MATERIAL_GUIDANCE }
  return renderRefusal(
    violation.code === 'task.document-type'
      ? refusal('task.document-type', condition, [
          { kind: 'edit', text: fix },
          guidance,
          overrideRemedy(pass.remedy('task.document-type').text),
        ])
      : refusal('task.document-shape', condition, [
          { kind: 'edit', text: fix },
          guidance,
          overrideRemedy(pass.remedy('task.document-shape').text),
        ]),
  )
}
