// concern: task document shape
/** The one policy for a task document: its types, its length, the sections it may not hold, which documents are exempt and how each break is refused. Pure; knows no store or verb, and reaches the override only through the port a caller passes. */
import { refusal, renderRefusal } from './refusal.ts'
import {
  FILED_ISSUE_REPORT_TITLE,
  LONG_MATERIAL_GUIDANCE,
  levelTwoHeadingKeys,
} from './task-shape.ts'

export const TASK_DOCUMENT_MAX = 20_000
/** The types a person or agent writes, as Bottega roles. */
export const TASK_DOCUMENT_TYPES = ['requirements', 'plan', 'research'] as const
const TYPES: readonly string[] = TASK_DOCUMENT_TYPES.map(
  (type) => `${type[0]!.toUpperCase()}${type.slice(1)}`,
)
/** Sections a task description owns. */
const DESCRIPTION_SECTIONS = ['Objective', 'Acceptance criteria', 'Out of scope']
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
/** The acceptance table a workflow keeps on its task. */
const ACCEPTANCE_TITLE = new RegExp(`${KEY_PREFIX.source}Acceptance$`)

/** The rules as the write verbs state them in their help. */
export const TASK_DOCUMENT_RULES = [
  'Document rules:',
  '  A document has one type, set by --role: requirements, plan or research; one of each per task.',
  `  The body is at most ${TASK_DOCUMENT_MAX} characters.`,
  `  No level-2 heading named ${FORBIDDEN.join(', ')}.`,
  `  Handoff and '<KEY> Acceptance' documents and the '${FILED_ISSUE_REPORT_TITLE}' document are the system's and are not judged.`,
  `  For long material, ${LONG_MATERIAL_GUIDANCE}.`,
].join('\n')

export type TaskDocumentCode = 'task.document-type' | 'task.document-shape'
export type TaskDocumentViolation = { code: TaskDocumentCode; rule: string }

export type TaskDocumentWrite = {
  /** The title the document has after the write, when the caller knows it. */
  title?: string
  /** The role the document has after the write, when the caller knows it. */
  role?: string | null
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
  return role === 'handoff' || name === FILED_ISSUE_REPORT_TITLE || ACCEPTANCE_TITLE.test(name)
}

/** Every rule broken by the fields a write touches; the system's documents break none. */
export function taskDocumentViolations(write: TaskDocumentWrite): TaskDocumentViolation[] {
  if (systemDocument(write)) return []
  const type = typeRule(write)
  const body = bodyRule(write.body)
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
