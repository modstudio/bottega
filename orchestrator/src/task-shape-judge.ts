// concern: task-shape-judge
/** Judges the title and description a tracker's task tool is about to write. Pure over the tool name and input; the override pass and the count arrive as ports. */
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import {
  isProseMirrorDocument,
  refusedTaskShape,
  TASK_TITLE_MAX,
  type TaskShapeViolation,
  taskShapeRefusal,
} from '../../shared/task-shape.ts'

/** The task tools judged, on any MCP server, and the argument each writes its title under. */
const TASK_TOOLS: Readonly<Record<string, { title: string; create: boolean }>> = {
  task_create: { title: 'title', create: true },
  task_update: { title: 'title', create: false },
  'create-task-tool': { title: 'summary', create: true },
  'update-task-tool': { title: 'summary', create: false },
}

/** The hook matcher for those tools, so the table above is the only list of them. */
export const TASK_WRITE_MATCHER = `^mcp__.+__(${Object.keys(TASK_TOOLS).join('|')})$`

type TaskWrite = {
  write: { title?: string; body?: string | null }
  titleField: string
  unjudged: string[]
}

/** The fields one tool call writes: a create writes both, an update only those it sends. */
function taskWrite(toolName: string, input: Record<string, unknown>): TaskWrite | null {
  const tool = TASK_TOOLS[toolName.split('__').at(-1) ?? '']
  if (!tool) return null
  const write: TaskWrite['write'] = {}
  const unjudged: string[] = []

  const title = input[tool.title] ?? (tool.create ? '' : undefined)
  if (typeof title === 'string') write.title = title
  else if (title !== undefined) unjudged.push(`${tool.title} (not text)`)

  const description = input.description
  if (typeof description === 'string') {
    if (isProseMirrorDocument(description)) unjudged.push('description (a ProseMirror document)')
    else write.body = description
  } else if (description !== undefined && description !== null) {
    unjudged.push('description (not markdown text)')
  } else if (tool.create || description === null) write.body = null

  if (!tool.create && input.find !== undefined) unjudged.push('description (a find/replace patch)')
  return { write, titleField: tool.title, unjudged }
}

export type TaskShapeJudgePorts = {
  /** True when a recorded override passes this code for this subject, spending it. */
  pass(code: TaskShapeViolation['code'], subject: { kind: string; id: string }): boolean
  remedy(
    code: TaskShapeViolation['code'],
    subject: { kind: string; id: string },
  ): { kind: 'edit'; text: string }
  count(code: TaskShapeViolation['code']): void
}

export type TaskShapeJudgment = {
  status: 'ok' | 'refused' | 'unchecked'
  /** One rendered refusal for each rule the call breaks and no override passes. */
  findings: string[]
  reason?: string
}

const fix = (violation: TaskShapeViolation, titleField: string): string =>
  violation.code === 'task.title-shape'
    ? `call the tool again with '${titleField}' as one line of at most ${TASK_TITLE_MAX} characters`
    : `call the tool again with 'description' as markdown holding '## Objective' and '## Acceptance criteria' (see ${PLATFORM_SLUG} task new --help)`

export function judgeTaskWrite(payload: unknown, ports: TaskShapeJudgePorts): TaskShapeJudgment {
  const { tool_name: name, tool_input: input } = (payload ?? {}) as Record<string, unknown>
  const parsed =
    typeof name === 'string' && input && typeof input === 'object'
      ? taskWrite(name, input as Record<string, unknown>)
      : null
  if (!parsed)
    return { status: 'unchecked', findings: [], reason: 'not a task create or update call' }

  const refused = refusedTaskShape(parsed.write, (code, subject) => ports.pass(code, subject))
  const findings = Array.from(refused, ({ violation, subject }) => {
    ports.count(violation.code)
    return taskShapeRefusal(violation, fix(violation, parsed.titleField), {
      remedy: (code) => ports.remedy(code, subject),
    })
  })
  if (findings.length) return { status: 'refused', findings }
  if (parsed.unjudged.length)
    return { status: 'unchecked', findings, reason: `not judged: ${parsed.unjudged.join(', ')}` }
  return { status: 'ok', findings }
}
