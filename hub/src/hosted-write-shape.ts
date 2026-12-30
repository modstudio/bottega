// concern: hosted write shape
/** Judges what a hosted write stores against the shared shape policies, and names the request field by which a client says which of those refusals it already passed. Knows no store, identity or route. */
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { renderOverrideRemedy } from '../../shared/override-vocabulary.ts'
import { newDocumentWrite, taskDocumentViolations } from '../../shared/task-document-shape.ts'
import {
  isProseMirrorDocument,
  requirementsPlaceRule,
  taskShapeViolations,
  taskTitleRule,
} from '../../shared/task-shape.ts'
import { noteShapeRule } from '../../shared/write-shape.ts'
import { EXPECT_HINT } from './task-shape-check.ts'

type Body = Record<string, unknown> | null
type Violation = { code: string; rule: string }

class HostedShapeRefusal extends Error {
  readonly remedy: string
  constructor(message: string, remedy: string) {
    super(message)
    this.remedy = remedy
  }
}

/** The request field a create sends; a write that passed nothing sends none. */
export function passedRefusalsField(passed: readonly string[]): { passedRefusals?: string[] } {
  return passed.length ? { passedRefusals: [...passed] } : {}
}

/** Each written field, with the shape code that refuses it. */
type Fields = Readonly<Record<string, string>>

/** The fields sent as something other than markdown text; null and absent are not sent. */
function unreadable(row: Record<string, unknown>, fields: Fields): Violation[] {
  return Object.entries(fields).flatMap(([name, code]) => {
    const sent = row[name]
    if (sent === undefined || sent === null) return []
    if (typeof sent !== 'string') return [{ code, rule: `'${name}' is not text` }]
    return isProseMirrorDocument(sent)
      ? [{ code, rule: `'${name}' is a ProseMirror document, not markdown text` }]
      : []
  })
}

/** A passed value that is not text is stored as its JSON, which a text column takes. */
function storable(row: Record<string, unknown>, fields: Fields): Record<string, unknown> {
  for (const name of Object.keys(fields)) {
    const sent = row[name]
    if (sent !== undefined && sent !== null && typeof sent !== 'string')
      row[name] = JSON.stringify(sent)
  }
  return row
}

/** Refuses the first violation the client did not pass. The field never reaches a writer's row. */
export function judgedHostedWrite(
  body: Body,
  write: string,
  violations: (row: Record<string, unknown>) => Violation[],
  fix: string | ((violation: Violation) => string),
  fields: Fields = {},
): Record<string, unknown> {
  const { passedRefusals, ...row } = body ?? {}
  const passed = new Set<unknown>(Array.isArray(passedRefusals) ? passedRefusals : [])
  const violation = [...unreadable(row, fields), ...violations(row)].find(
    (candidate) => !passed.has(candidate.code),
  )
  if (!violation) return storable(row, fields)
  throw new HostedShapeRefusal(
    `refusing the ${write} write: ${violation.rule}`,
    `${typeof fix === 'string' ? fix : fix(violation)}; or ${renderOverrideRemedy({ bin: PLATFORM_SLUG, code: violation.code })}`,
  )
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

export function judgedHostedTask(body: Body): Record<string, unknown> {
  return judgedHostedWrite(
    body,
    'task',
    (row) =>
      taskShapeViolations({
        title: text(row.title),
        body: typeof row.body === 'string' ? row.body : null,
      }),
    `send a one-line title and a markdown description with '## Objective' and '## Acceptance criteria' (see ${PLATFORM_SLUG} task new --help)`,
    { title: 'task.title-shape', body: 'task.description-shape' },
  )
}

export function judgedHostedDocument(body: Body): Record<string, unknown> {
  return judgedHostedWrite(
    body,
    'task document',
    (row) => {
      const role = typeof row.role === 'string' ? row.role : null
      return taskDocumentViolations(
        newDocumentWrite({ title: text(row.title), body: text(row.body) }, role),
      )
    },
    `write a typed document with ${PLATFORM_SLUG} task doc put <KEY> --role <type> --body-file <path>`,
    { title: 'task.document-type', body: 'task.document-shape' },
  )
}

/** The one-place requirements rule, asked once the writer has read the task's stored description. */
export function hostedRequirementsPlace(
  body: Body,
  key: string,
  command = `${PLATFORM_SLUG} task doc put ${key} --role requirements --body-file <path>`,
): (description: string | null) => void {
  return (description) => {
    judgedHostedWrite(
      body,
      'task document',
      (row) => {
        const rule = requirementsPlaceRule(description, row.role === 'requirements')
        return rule ? [{ code: 'task.document-shape', rule }] : []
      },
      `first put the section's text in the document file, with the text the document keeps; then rewrite the description without the section: \`${PLATFORM_SLUG} task set ${key} --body-file <path to the description without '## Requirements'> --force ${EXPECT_HINT}\`; then run the write again: \`${command}\``,
    )
  }
}

/** A sighting of an existing note stores no text of its own. */
export function judgedHostedNote(body: Body): Record<string, unknown> {
  return judgedHostedWrite(
    body,
    'note',
    (row) => {
      const rule = row.sameAs ? null : noteShapeRule(text(row.text))
      return rule ? [{ code: 'note.text-shape', rule }] : []
    },
    `send a point on the first line, then optional evidence after one blank line (see ${PLATFORM_SLUG} note new --help)`,
    body?.sameAs ? {} : { text: 'note.text-shape' },
  )
}

/** A blank or absent title is left to the route's own refusal of a promotion without one. */
export function judgedHostedPromotion(body: Body): Record<string, unknown> {
  return judgedHostedWrite(
    body,
    'task',
    (row) => {
      const title = text(row.title).trim()
      const rule = title ? taskTitleRule(title) : null
      return rule ? [{ code: 'task.title-shape', rule }] : []
    },
    `pass the point as one short line: ${PLATFORM_SLUG} note promote <note> --title "<the point>"`,
    { title: 'task.title-shape' },
  )
}

/** A shape refusal as one reason, its rule and then its remedy; null for any other error. */
export function hostedShapeReason(error: unknown): string | null {
  return error instanceof HostedShapeRefusal ? `${error.message}; ${error.remedy}` : null
}

/** The 422 answer a shape refusal earns, or null for any other error. */
export function hostedShapeResponse(error: unknown): Response | null {
  if (!(error instanceof HostedShapeRefusal)) return null
  return Response.json({ error: error.message, remedy: error.remedy }, { status: 422 })
}
