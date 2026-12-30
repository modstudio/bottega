// concern: task shape
/** The one policy for a task's title and description: what breaks the shape, which breaks an override pass leaves standing, how each is refused, and how generated text is made to conform. Pure; knows no store or verb, and reaches the override only through the port a caller passes. */
import { fromMarkdown } from 'mdast-util-from-markdown'
import { clipText } from './clip-text.ts'
import { refusal, renderRefusal } from './refusal.ts'

export const TASK_TITLE_MAX = 80
export const TASK_DESCRIPTION_MAX = 2000
/** The task document that holds a filed issue's full report. */
export const FILED_ISSUE_REPORT_TITLE = 'Filed issue report'
/** Where long material belongs, said by every refusal that turns it away. */
export const LONG_MATERIAL_GUIDANCE =
  "move detail into the task's Requirements (rules, specs, exact text, tables the work must satisfy), Plan (approach, steps, design, rejected options), Research (findings, evidence, measurements, reproduction), Acceptance (results with proof) or Sketch (screens and states) document. Status goes in context, progress in comments and decisions in rulings, never in a document; only a task held in another tracker takes a Decisions document"

/** The section whose text may instead be a document, never both. */
export const REQUIREMENTS_SECTION = 'Requirements'
export const SECTIONS = [
  'Objective',
  REQUIREMENTS_SECTION,
  'Acceptance criteria',
  'Out of scope',
  'Context',
] as const
export const REQUIRED_SECTIONS: readonly string[] = ['Objective', 'Acceptance criteria']
export const STATUS_SECTION = 'Status / where we are'
export const STATUS_SECTION_MAX = 300

type TaskShapeCode = 'task.title-shape' | 'task.description-shape'
export type TaskShapeViolation = { code: TaskShapeCode; rule: string }

/** The rule a title breaks, or null when it conforms. */
export function taskTitleRule(title: string): string | null {
  if (!title.trim()) return 'a title must not be empty'
  if (/[\r\n\u2028\u2029]/.test(title)) return 'a title is one line'
  if (title.length > TASK_TITLE_MAX)
    return `a title is at most ${TASK_TITLE_MAX} characters (this one has ${title.length})`
  return null
}

type Heading = { name: string; start: number; end: number }

function levelTwoSections(body: string): { headings: Heading[]; filled: boolean[] } {
  const headings: Heading[] = []
  const filled: boolean[] = []
  for (const node of fromMarkdown(body).children) {
    if (node.type === 'heading' && node.depth === 2) {
      const start = node.position!.start.offset!
      const end = node.position!.end.offset!
      const source = body.slice(start, end).split('\n')[0]!
      headings.push({ name: source.replace(/^\s*##\s*|\s*#*\s*$/g, ''), start, end })
      filled.push(false)
    } else if (headings.length && node.type !== 'html') filled[filled.length - 1] = true
  }
  return { headings, filled }
}

/** A heading matches a section whatever its letter case. */
const sectionKey = (name: string): string => name.toLowerCase()

/** The level-2 headings of a markdown body, each as the key a section name is matched by. */
export function levelTwoHeadingKeys(body: string): string[] {
  return levelTwoSections(body).headings.map((heading) => sectionKey(heading.name))
}

const SECTION_KEYS: readonly string[] = SECTIONS.map(sectionKey)
const STATUS_SECTION_KEY = sectionKey(STATUS_SECTION)

function orderRule(names: readonly string[]): string | null {
  const allowed = `${SECTIONS.map((name) => `'## ${name}'`).join(', ')}, or '## ${STATUS_SECTION}' anywhere`
  const positions = names.map((name) => SECTION_KEYS.indexOf(sectionKey(name)))
  const unknown = names[positions.indexOf(-1)]
  if (unknown !== undefined)
    return `a description has no level-2 section but ${allowed} (found '## ${unknown}')`
  if (positions.some((position, index) => index > 0 && position <= positions[index - 1]!))
    return `a description's sections appear once each, in this order: ${allowed}`
  return null
}

/** The rule a description breaks, or null when it conforms. An absent description breaks it. */
export function taskDescriptionRule(body: string | null | undefined): string | null {
  const text = body ?? ''
  if (text.length > TASK_DESCRIPTION_MAX)
    return `a description is at most ${TASK_DESCRIPTION_MAX} characters (this one has ${text.length}); ${LONG_MATERIAL_GUIDANCE}`
  const { headings, filled } = levelTwoSections(text)
  const names = headings.map((heading) => heading.name)
  const keys = names.map(sectionKey)
  const missing = REQUIRED_SECTIONS.find((name) => !keys.includes(sectionKey(name)))
  if (missing) return `a description requires a '## ${missing}' section`
  const statusIndexes = keys.flatMap((key, index) => (key === STATUS_SECTION_KEY ? [index] : []))
  if (statusIndexes.length > 1) return `the '## ${STATUS_SECTION}' section may appear at most once`
  const statusIndex = statusIndexes[0]
  if (statusIndex !== undefined) {
    const heading = headings[statusIndex]!
    const bodyEnd = headings[statusIndex + 1]?.start ?? text.length
    const length = text.slice(heading.end, bodyEnd).trim().length
    if (length > STATUS_SECTION_MAX)
      return `the '## ${STATUS_SECTION}' section is at most ${STATUS_SECTION_MAX} characters (this one has ${length}); detail belongs in the hand-off (resume) document`
  }
  const orderedNames = names.filter((_, index) => index !== statusIndex)
  const order = orderRule(orderedNames)
  if (order) return order
  const empty = REQUIRED_SECTIONS.find((name) => !filled[keys.indexOf(sectionKey(name))])
  return empty ? `the '## ${empty}' section must not be empty` : null
}

/** A task's requirements have one home: the description's section or the Requirements document. */
export function requirementsPlaceRule(
  description: string | null | undefined,
  hasRequirementsDocument: boolean,
): string | null {
  if (!hasRequirementsDocument) return null
  if (!levelTwoHeadingKeys(description ?? '').includes(sectionKey(REQUIREMENTS_SECTION)))
    return null
  return "a task's requirements are in one place, the description's '## Requirements' section or its Requirements document, never both"
}

/** A rich-text document serialized as JSON: its sections are not markdown, so it cannot be judged. */
export function isProseMirrorDocument(text: string): boolean {
  if (!text.trimStart().startsWith('{')) return false
  try {
    return (JSON.parse(text) as { type?: unknown } | null)?.type === 'doc'
  } catch {
    return false
  }
}

/** Every shape rule broken by the fields a write touches; a field left undefined is not judged. */
export function taskShapeViolations(write: {
  title?: string
  body?: string | null
}): TaskShapeViolation[] {
  const title = write.title === undefined ? null : taskTitleRule(write.title)
  const body = write.body === undefined ? null : taskDescriptionRule(write.body)
  return [
    ...(title ? [{ code: 'task.title-shape' as const, rule: title }] : []),
    ...(body ? [{ code: 'task.description-shape' as const, rule: body }] : []),
  ]
}

type TaskShapeSubject = { kind: string; id: string }

/**
 * Each broken rule no override passes, with the subject a pass is recorded for. Lazy, so a caller
 * that refuses at the first one spends no pass on the rest.
 */
export function* refusedTaskShape(
  write: { title?: string; body?: string | null },
  pass: (code: TaskShapeCode, subject: TaskShapeSubject) => boolean,
): Generator<{ violation: TaskShapeViolation; subject: TaskShapeSubject }> {
  for (const violation of taskShapeViolations(write)) {
    const subject = { kind: 'title', id: write.title ?? violation.rule }
    if (!pass(violation.code, subject)) yield { violation, subject }
  }
}

/** A pass port's remedy is always an edit; restating it inline lets the remedy checks read it. */
const overrideRemedy = (text: string) => ({ kind: 'edit' as const, text })

/** The refusal a broken rule earns at every place a task is written: how to fix the text, then how to pass it. */
export function taskShapeRefusal(
  violation: TaskShapeViolation,
  fix: string,
  pass: { remedy(code: TaskShapeCode): { kind: 'edit'; text: string } },
): string {
  const condition = `refusing the task write: ${violation.rule}`
  return renderRefusal(
    violation.code === 'task.title-shape'
      ? refusal('task.title-shape', condition, [
          { kind: 'edit', text: fix },
          overrideRemedy(pass.remedy('task.title-shape').text),
        ])
      : refusal('task.description-shape', condition, [
          { kind: 'edit', text: fix },
          overrideRemedy(pass.remedy('task.description-shape').text),
        ]),
  )
}

/** A generated title made to conform: one line, cut to the limit. */
export function conformingTaskTitle(title: string): string {
  return clipText(title.replace(/\s+/g, ' ').trim(), TASK_TITLE_MAX)
}

/** Keeps quoted text from opening a heading, a code fence or an HTML block inside a generated section. */
function quotedMarkdown(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^(\s*)(?=#|```|~~~|<|=+\s*$|-+\s*$)/, '$1\\'))
    .join('\n')
    .trim()
}

/** A required section is never generated empty. */
function stated(text: string): string {
  return text || '(none stated)'
}

/**
 * A generated description that conforms: the objective and criteria are quoted and cut to their
 * room, and context lines are kept whole for as long as they fit.
 */
export function conformingTaskDescription(input: {
  objective: string
  criteria: string
  context?: { lead: string; lines?: readonly string[]; omitted?: (count: number) => string }
}): string {
  const criteria = stated(clipText(quotedMarkdown(input.criteria.replace(/\s+/g, ' ')), 500))
  const lead = input.context ? clipText(quotedMarkdown(input.context.lead), 300) : ''
  const lines = (input.context?.lines ?? []).map((line) => quotedMarkdown(line))
  const render = (objective: string, context: readonly string[]) =>
    [
      `## Objective\n\n${objective}`,
      `## Acceptance criteria\n\n- [ ] ${criteria}`,
      ...(context.length ? [`## Context\n\n${context.join('\n\n')}`] : []),
    ].join('\n\n')
  const reserve = 200
  const fixed = render('', lead ? [lead] : []).length + (lines.length ? reserve : 0)
  const objective = stated(clipText(quotedMarkdown(input.objective), TASK_DESCRIPTION_MAX - fixed))
  const context = lead ? [lead] : []
  const omitted = input.context?.omitted
  for (const [index, line] of lines.entries()) {
    const rest = lines.length - index - 1
    const tail = rest && omitted ? [omitted(rest)] : []
    if (render(objective, [...context, line, ...tail]).length > TASK_DESCRIPTION_MAX) {
      if (omitted) context.push(omitted(rest + 1))
      break
    }
    context.push(line)
  }
  return render(objective, context)
}
