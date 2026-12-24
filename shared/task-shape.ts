// concern: task shape
/** The one policy for a task's title and description: what breaks the shape, and how generated text is made to conform. Pure; knows no store, verb or override. */
import { fromMarkdown } from 'mdast-util-from-markdown'

export const TASK_TITLE_MAX = 80
export const TASK_DESCRIPTION_MAX = 2000
/** The task document that holds a filed issue's full report. */
export const FILED_ISSUE_REPORT_TITLE = 'Filed issue report'

const SECTIONS = ['Objective', 'Acceptance criteria', 'Out of scope', 'Context'] as const
const REQUIRED_SECTIONS: readonly string[] = ['Objective', 'Acceptance criteria']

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

function orderRule(names: readonly string[]): string | null {
  const allowed = SECTIONS.map((name) => `'## ${name}'`).join(', ')
  const positions = names.map((name) => SECTIONS.indexOf(name as (typeof SECTIONS)[number]))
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
    return `a description is at most ${TASK_DESCRIPTION_MAX} characters (this one has ${text.length})`
  const { headings, filled } = levelTwoSections(text)
  const names = headings.map((heading) => heading.name)
  const missing = REQUIRED_SECTIONS.find((name) => !names.includes(name))
  if (missing) return `a description requires a '## ${missing}' section`
  const order = orderRule(names)
  if (order) return order
  const empty = names.find((name, index) => REQUIRED_SECTIONS.includes(name) && !filled[index])
  return empty ? `the '## ${empty}' section must not be empty` : null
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

/** Cut text to `max` characters, marking the cut. */
function clipText(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`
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
