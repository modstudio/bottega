// concern: hosted write shape
/** Judges what a hosted create request writes against the shared shape policies, and names the request field by which a client says which of those refusals it already passed. Knows no store, identity or route. */
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { renderOverrideEntry } from '../../shared/override-vocabulary.ts'
import { taskDocumentViolations } from '../../shared/task-document-shape.ts'
import {
  requirementsPlaceRule,
  taskShapeViolations,
  taskTitleRule,
} from '../../shared/task-shape.ts'
import { noteShapeRule } from '../../shared/write-shape.ts'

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

/** Refuses the first violation the client did not pass. The field never reaches a writer's row. */
function judge(
  body: Body,
  write: string,
  violations: (row: Record<string, unknown>) => Violation[],
  fix: string,
): Record<string, unknown> {
  const { passedRefusals, ...row } = body ?? {}
  const passed = new Set<unknown>(Array.isArray(passedRefusals) ? passedRefusals : [])
  const violation = violations(row).find((candidate) => !passed.has(candidate.code))
  if (!violation) return row
  const override = renderOverrideEntry({
    bin: PLATFORM_SLUG,
    code: violation.code,
    followedBy: '<command>',
  })
  throw new HostedShapeRefusal(
    `refusing the ${write} write: ${violation.rule}`,
    `${fix}; or pass the refusal with a recorded override: ${override}`,
  )
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

export function judgedHostedTask(body: Body): Record<string, unknown> {
  return judge(
    body,
    'task',
    (row) =>
      taskShapeViolations({
        title: text(row.title),
        body: typeof row.body === 'string' ? row.body : null,
      }),
    `send a one-line title and a markdown description with '## Objective' and '## Acceptance criteria' (see ${PLATFORM_SLUG} task new --help)`,
  )
}

export function judgedHostedDocument(body: Body): Record<string, unknown> {
  return judge(
    body,
    'task document',
    (row) => {
      const role = typeof row.role === 'string' ? row.role : null
      const title = text(row.title)
      return taskDocumentViolations({
        title,
        role,
        titled: true,
        type: role,
        body: text(row.body),
      })
    },
    `write a typed document with ${PLATFORM_SLUG} task doc put <KEY> --role <type> --body-file <path>`,
  )
}

/** The one-place requirements rule, asked once the writer has read the task's stored description. */
export function hostedRequirementsPlace(
  body: Body,
  key: string,
): (description: string | null) => void {
  return (description) => {
    judge(
      body,
      'task document',
      (row) => {
        const rule = requirementsPlaceRule(description, row.role === 'requirements')
        return rule ? [{ code: 'task.document-shape', rule }] : []
      },
      `first rewrite the description without '## Requirements' with ${PLATFORM_SLUG} task set ${key} --body-file <path> --force, then write the document again`,
    )
  }
}

/** A sighting of an existing note stores no text of its own. */
export function judgedHostedNote(body: Body): Record<string, unknown> {
  return judge(
    body,
    'note',
    (row) => {
      const rule = row.sameAs ? null : noteShapeRule(text(row.text))
      return rule ? [{ code: 'note.text-shape', rule }] : []
    },
    `send a point on the first line, then optional evidence after one blank line (see ${PLATFORM_SLUG} note new --help)`,
  )
}

export function judgedHostedPromotion(body: Body, title: string): void {
  judge(
    body,
    'task',
    () => {
      const rule = taskTitleRule(title)
      return rule ? [{ code: 'task.title-shape', rule }] : []
    },
    `pass the point as one short line: ${PLATFORM_SLUG} note promote <note> --title "<the point>"`,
  )
}

/** The 422 answer a shape refusal earns, or null for any other error. */
export function hostedShapeResponse(error: unknown): Response | null {
  if (!(error instanceof HostedShapeRefusal)) return null
  return Response.json({ error: error.message, remedy: error.remedy }, { status: 422 })
}
