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

/**
 * Every document type with its body cap and the sections suggested for it, which are never
 * checked. A type marked `trackerOnly` is kept only in another tracker's task: no verb or store
 * of this platform holds it. A type marked `filerOnly` is
 * written only by an automated filer: every write that names it as the type it sets is refused.
 */
const TYPE_SHAPES = {
  requirements: {
    max: 12_000,
    suggested: 'Rules, Wording, Edge cases, Help articles, Open questions',
    trackerOnly: false,
    filerOnly: false,
  },
  plan: {
    max: 15_000,
    suggested: 'Current state, Approach, Steps, Risks',
    trackerOnly: false,
    filerOnly: false,
  },
  research: {
    max: 12_000,
    suggested: 'What was checked, Evidence, Not established',
    trackerOnly: false,
    filerOnly: false,
  },
  acceptance: {
    max: 10_000,
    suggested: 'Results for each criterion with proof, Not verified',
    trackerOnly: false,
    filerOnly: false,
  },
  decisions: {
    max: 10_000,
    suggested: 'Decision, Why, Options considered',
    trackerOnly: true,
    filerOnly: false,
  },
  sketch: {
    max: 10_000,
    suggested: 'One heading per screen or state',
    trackerOnly: false,
    filerOnly: false,
  },
  report: {
    max: 40_000,
    suggested: 'One heading per audit area',
    trackerOnly: true,
    filerOnly: true,
  },
} as const

type TypeShapes = typeof TYPE_SHAPES
type TrackerDocumentType = keyof TypeShapes
type TaskDocumentType = {
  [Type in TrackerDocumentType]: TypeShapes[Type]['trackerOnly'] extends true ? never : Type
}[TrackerDocumentType]
const TRACKER_TYPES = Object.keys(TYPE_SHAPES) as TrackerDocumentType[]
/** The types a person or agent writes, as Bottega roles. */
export const TASK_DOCUMENT_TYPES = TRACKER_TYPES.filter(
  (type): type is TaskDocumentType => !TYPE_SHAPES[type].trackerOnly,
)
export const isTaskDocumentType = (role: unknown): role is TaskDocumentType =>
  (TASK_DOCUMENT_TYPES as readonly unknown[]).includes(role)
/** The tracker types an agent or person may write. */
const AUTHORED_TYPES = TRACKER_TYPES.filter((type) => !TYPE_SHAPES[type].filerOnly)
const UNTYPED_MAX = Math.max(...AUTHORED_TYPES.map((type) => TYPE_SHAPES[type].max))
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
export const taskDocumentTitle = (type: TrackerDocumentType): string =>
  `${type[0]!.toUpperCase()}${type.slice(1)}`
const TYPES: readonly string[] = TASK_DOCUMENT_TYPES.map(taskDocumentTitle)
/** The titles a write into another tracker may give a document. */
export const TRACKER_DOCUMENT_TITLES: readonly string[] = AUTHORED_TYPES.map(taskDocumentTitle)

const count = (value: number): string => value.toLocaleString('en-US')

/** One line for each authored type, tracker-only ones included: its title, cap and suggested sections. */
export const taskDocumentShapeLines = (types: readonly TrackerDocumentType[] = AUTHORED_TYPES) =>
  types.map((type) => {
    const { max, suggested, trackerOnly } = TYPE_SHAPES[type]
    const only = trackerOnly ? '; only for a task held in another tracker' : ''
    return `  ${taskDocumentTitle(type)} (max ${count(max)}${only}): ${suggested}`
  })
/** The one type that may hold a section of the records'. */
const PLAN_TYPE: TrackerDocumentType = 'plan'
/** Sections a task description owns. */
const DESCRIPTION_SECTIONS = ['Objective', 'Acceptance criteria', 'Out of scope', STATUS_SECTION]
/** The one of those sections a Plan may hold. */
const PLAN_SECTION = 'Current state'
/** Sections stored context, rulings and comments own. */
const RECORD_SECTIONS = ['Status', PLAN_SECTION, 'Progress', 'Next steps', 'Decisions', 'Handoff']
const FORBIDDEN = [...DESCRIPTION_SECTIONS, ...RECORD_SECTIONS]
/** A tracker title may lead with its task key, as workflow steps name documents. */
const KEY_PREFIX = /^[A-Z][A-Z0-9]*-\d+ /
/** The values of a tracker tool's own `type` argument that must agree with the type named. */
const DECLARED_TYPES: readonly unknown[] = ['requirements', 'plan']

/** The rules as the write verbs state them in their help. */
export const TASK_DOCUMENT_RULES = [
  'Document rules:',
  `  A document has one type, set by --role: ${TASK_DOCUMENT_TYPES.join(', ')}; one of each per task.`,
  `  A typed document is titled by its type (${TYPES.join(', ')}); '${PLATFORM_SLUG} task doc put' writes it.`,
  '  Each type caps its body. Its sections are suggestions; none is required.',
  "  Requirements go here or in the description's '## Requirements' section, never both.",
  ...taskDocumentShapeLines(TASK_DOCUMENT_TYPES).map((line) => `  ${line}`),
  `  No level-2 heading named ${FORBIDDEN.join(', ')}; a Plan may hold '${PLAN_SECTION}'.`,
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
  /** True when the write gives a stored document a new type. */
  retyped?: boolean
  /** True when the write sets the title or the role, so the two must agree. */
  titled?: boolean
  /** The type this write sets: a role, or a tracker's title. Undefined when not touched. */
  type?: string | null
  /** A tracker tool's own `type` argument, which may not name another type than `type`. */
  declaredType?: unknown
  /** The body this write changes. */
  body?: string
  /** True for a write into another tracker's task, which names no role. */
  tracker?: boolean
}

/** What a new document writes. */
export function newDocumentWrite(
  input: { title: string; body?: string },
  role: string | null,
): TaskDocumentWrite {
  return { title: input.title, role, titled: true, type: role, body: input.body ?? '' }
}

export type DocumentText = { title: string; role: string | null; body: string }
export type DocumentTextChanges = { title?: string; body?: string; role?: string | null }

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
    retyped,
    titled:
      changes.role !== undefined || (changes.title !== undefined && changes.title !== before.title),
    type: changes.role,
    body: retyped ? (changes.body ?? before.body) : changedBody,
  }
}

/** The type a role or title names, whether or not a tracker title leads with its task key. */
function namedType(name: string | null | undefined): TrackerDocumentType | undefined {
  const key = name?.replace(KEY_PREFIX, '').toLowerCase()
  return TRACKER_TYPES.find((type) => type === key)
}

function typeRule({ type, declaredType, tracker }: TaskDocumentWrite): string | null {
  if (type === undefined) return null
  const named = namedType(type)
  const shape = named && TYPE_SHAPES[named]
  if (!shape || shape.filerOnly || (!tracker && shape.trackerOnly))
    return `a document has a type: ${(tracker ? TRACKER_DOCUMENT_TITLES : TYPES).join(', ')}`
  if (DECLARED_TYPES.includes(declaredType) && declaredType !== named)
    return `the type argument '${declaredType}' names another type than '${type}'`
  return null
}

/** A tracker write names no role, so only a Bottega document is held to its type's title. */
function titleRule({ titled, role, title }: TaskDocumentWrite): string | null {
  if (!titled || !isTaskDocumentType(role) || title === taskDocumentTitle(role)) return null
  return `the ${role} document is titled '${taskDocumentTitle(role)}'`
}

/**
 * The body is judged as the type the write sets, else the one its role or title already names.
 * An unknown type takes the largest authored cap; a tracker's may be a Plan, so it may hold its section.
 */
function bodyRule({ body, type, role, title, tracker }: TaskDocumentWrite): string | null {
  if (body === undefined) return null
  const named = namedType(type) ?? namedType(role) ?? namedType(title)
  // Bottega holds no filer-only document, so there its name raises no cap; a tracker's may be one.
  const judged = named && (tracker || !TYPE_SHAPES[named].filerOnly) ? named : undefined
  const max = judged ? TYPE_SHAPES[judged].max : UNTYPED_MAX
  if (body.length > max)
    return `a ${judged ? `${judged} ` : ''}document is at most ${max} characters (this one has ${body.length})`
  const keys = levelTwoHeadingKeys(body)
  const plan = judged === PLAN_TYPE || (tracker && !judged)
  const found = FORBIDDEN.find(
    (name) => !(plan && name === PLAN_SECTION) && keys.includes(name.toLowerCase()),
  )
  if (!found) return null
  let owner = 'stored context, rulings and comments'
  if (DESCRIPTION_SECTIONS.includes(found)) owner = 'the task description'
  if (found === PLAN_SECTION) owner = 'a Plan document'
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
  const body = system ? null : bodyRule(write)
  return [
    ...(type ? [{ code: 'task.document-type' as const, rule: type }] : []),
    ...(body ? [{ code: 'task.document-shape' as const, rule: body }] : []),
  ]
}

/** The document rules of a tracker write as data, for a validator that cannot call this module. */
export const taskDocumentContract = () => ({
  types: TRACKER_TYPES.map((type) => ({
    type,
    title: taskDocumentTitle(type),
    max: TYPE_SHAPES[type].max,
    trackerOnly: TYPE_SHAPES[type].trackerOnly,
    filerOnly: TYPE_SHAPES[type].filerOnly,
  })),
  untypedMax: UNTYPED_MAX,
  titleKeyPrefixPattern: KEY_PREFIX.source,
  checkedTypeArguments: [...DECLARED_TYPES] as string[],
  forbiddenSections: [...FORBIDDEN],
  planType: PLAN_TYPE as string,
  planOnlySection: PLAN_SECTION,
  exemptTitle: FILED_ISSUE_REPORT_TITLE,
})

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
