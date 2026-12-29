// concern: task-shape-judge
/** Judges the task or task document a tracker's tool is about to write. Pure over the tool name and input; the exempt teams, the override pass and the count arrive as ports. */
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import {
  refusedTaskDocument,
  type TaskDocumentViolation,
  type TaskDocumentWrite,
  TRACKER_DOCUMENT_TITLES,
  taskDocumentRefusal,
} from '../../shared/task-document-shape.ts'
import {
  isProseMirrorDocument,
  refusedTaskShape,
  TASK_TITLE_MAX,
  type TaskShapeViolation,
  taskShapeRefusal,
} from '../../shared/task-shape.ts'
import { withTaskWritingGuide } from '../../shared/task-writing-guide.ts'
import { resolveTrackerAgentActions } from '../../shared/tracker-actions.ts'

/** The argument each tracker protocol's task tools write a title under. */
const TITLE_ARGUMENTS = {
  'workspace-mcp': 'summary',
  'cursor-mcp': 'title',
  'array-mcp': 'title',
} as const

/** The task tools judged, on any MCP server: each tracker protocol's create and update. */
const TASK_TOOLS: Readonly<Record<string, { title: string; create: boolean }>> = Object.fromEntries(
  Object.entries(TITLE_ARGUMENTS).flatMap(([protocol, title]) => {
    const actions = resolveTrackerAgentActions(protocol as keyof typeof TITLE_ARGUMENTS)
    return [
      [actions.create!, { title, create: true }],
      [actions.update!, { title, create: false }],
    ]
  }),
)

/** The task document tools judged, on any MCP server, each with whether it creates. */
const DOCUMENT_TOOLS: Readonly<Record<string, boolean>> = {
  [resolveTrackerAgentActions('workspace-mcp').document!]: true,
  [resolveTrackerAgentActions('workspace-mcp')['document-update']!]: false,
}

/** The hook matcher for those tools, so the tables above are the only list of them. */
export const TASK_WRITE_MATCHER = `^mcp__.+__(${[...Object.keys(TASK_TOOLS), ...Object.keys(DOCUMENT_TOOLS)].join('|')})$`

type TaskWrite = {
  write: { title?: string; body?: string | null }
  titleField: string
  unjudged: string[]
}

/** The title a call writes: a null one is empty, and a create that sends none writes an empty one. */
function writtenTitle(sent: unknown, create: boolean): unknown {
  if (sent === null) return ''
  return sent === undefined && create ? '' : sent
}

/**
 * The fields one tool call writes: a create writes both, an update only those it sends. An
 * unrelated server's tool may share a name, so a call carrying neither argument writes no field.
 */
function taskWrite(toolName: string, input: Record<string, unknown>): TaskWrite | null {
  const tool = TASK_TOOLS[toolName.split('__').at(-1) ?? '']
  if (!tool) return null
  const write: TaskWrite['write'] = {}
  const unjudged: string[] = []

  const create = tool.create && (tool.title in input || 'description' in input)
  const title = writtenTitle(input[tool.title], create)
  if (typeof title === 'string') write.title = title
  else if (title !== undefined) unjudged.push(`${tool.title} (not text)`)

  const description = input.description
  if (typeof description === 'string') {
    if (isProseMirrorDocument(description)) unjudged.push('description (a ProseMirror document)')
    else write.body = description
  } else if (description !== undefined && description !== null) {
    unjudged.push('description (not markdown text)')
  } else if (create || description === null) write.body = null

  if (!tool.create && input.find !== undefined) unjudged.push('description (a find/replace patch)')
  return { write, titleField: tool.title, unjudged }
}

type DocumentWrite = { write: TaskDocumentWrite; unjudged: string[] }

/** The body a document call sends, or why it cannot be judged. */
function documentBody(content: unknown): { body?: string; unjudged?: string } {
  if (content === undefined || content === null) return {}
  if (typeof content !== 'string') return { unjudged: 'content (not markdown text)' }
  return isProseMirrorDocument(content)
    ? { unjudged: 'content (a ProseMirror document)' }
    : { body: content }
}

/** A tracker document's type is its title; a create that sends none writes an empty one. */
function documentWrite(toolName: string, input: Record<string, unknown>): DocumentWrite | null {
  const create = DOCUMENT_TOOLS[toolName.split('__').at(-1) ?? '']
  if (create === undefined) return null
  const unjudged: string[] = []
  const write: TaskDocumentWrite = { tracker: true }

  const title = writtenTitle(input.title, create && ('title' in input || 'content' in input))
  if (typeof title === 'string')
    Object.assign(write, { title, type: title, declaredType: input.type })
  else if (title !== undefined) unjudged.push('title (not text)')

  const content = documentBody(input.content)
  if (content.body !== undefined) write.body = content.body
  if (content.unjudged) unjudged.push(content.unjudged)
  if (!create && input.find !== undefined) unjudged.push('content (a find/replace patch)')
  return { write, unjudged }
}

type ViolationCode = TaskShapeViolation['code'] | TaskDocumentViolation['code']

export type TaskShapeJudgePorts = {
  /** The team keys whose tasks the named MCP server's project exempts from the shape. */
  exemptTeams(server: string): readonly string[]
  /** True when a recorded override passes this code for this subject, spending it. */
  pass(code: ViolationCode, subject: { kind: string; id: string }): boolean
  remedy(code: ViolationCode, subject: { kind: string; id: string }): { kind: 'edit'; text: string }
  count(code: ViolationCode): void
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

const documentFix = (violation: TaskDocumentViolation): string =>
  violation.code === 'task.document-type'
    ? `call the tool again with 'title' as one of ${TRACKER_DOCUMENT_TITLES.join(', ')} (a task key may lead it), and no 'type' naming another`
    : "call the tool again with 'content' as markdown that keeps the document rules"

/** The exempt team a call names, by its `team`/`team_id` argument or its `<team>-<number>` task key. */
function exemptTeam(
  { team, team_id: teamId, id, task_id: taskId }: Record<string, unknown>,
  exempt: readonly string[],
): string | undefined {
  const names = (key: string, value: unknown) =>
    typeof value === 'string' &&
    value.startsWith(`${key}-`) &&
    /^\d+$/.test(value.slice(key.length + 1))
  return exempt.find(
    (key) => team === key || teamId === key || names(key, id) || names(key, taskId),
  )
}

function taskFindings({ write, titleField }: TaskWrite, ports: TaskShapeJudgePorts): string[] {
  const refused = refusedTaskShape(write, (code, subject) => ports.pass(code, subject))
  const findings = Array.from(refused, ({ violation, subject }) => {
    ports.count(violation.code)
    return taskShapeRefusal(violation, fix(violation, titleField), {
      remedy: (code) => ports.remedy(code, subject),
    })
  })
  return withTaskWritingGuide(findings)
}

function documentFindings({ write }: DocumentWrite, ports: TaskShapeJudgePorts): string[] {
  const refused = refusedTaskDocument(write, (code, subject) => ports.pass(code, subject))
  const findings = Array.from(refused, ({ violation, subject }) => {
    ports.count(violation.code)
    return taskDocumentRefusal(violation, documentFix(violation), {
      remedy: (code) => ports.remedy(code, subject),
    })
  })
  return withTaskWritingGuide(findings)
}

/** The write one tool call makes, with how it is judged; null for any other tool. */
function judgedWrite(payload: unknown) {
  const { tool_name: name, tool_input: input } = (payload ?? {}) as Record<string, unknown>
  if (typeof name !== 'string' || !input || typeof input !== 'object') return null
  const args = input as Record<string, unknown>
  const server = name.split('__')[1] ?? ''
  const task = taskWrite(name, args)
  if (task)
    return {
      server,
      args,
      unjudged: task.unjudged,
      judge: (ports: TaskShapeJudgePorts) => taskFindings(task, ports),
    }
  const document = documentWrite(name, args)
  return document
    ? {
        server,
        args,
        unjudged: document.unjudged,
        judge: (ports: TaskShapeJudgePorts) => documentFindings(document, ports),
      }
    : null
}

export function judgeTaskWrite(payload: unknown, ports: TaskShapeJudgePorts): TaskShapeJudgment {
  const parsed = judgedWrite(payload)
  if (!parsed)
    return { status: 'unchecked', findings: [], reason: 'not a task or task document write' }

  const team = exemptTeam(parsed.args, ports.exemptTeams(parsed.server))
  if (team !== undefined)
    return {
      status: 'unchecked',
      findings: [],
      reason: `not judged: team ${team} is exempt (tracker.shapeExemptTeams)`,
    }

  const findings = parsed.judge(ports)
  if (findings.length) return { status: 'refused', findings }
  if (parsed.unjudged.length)
    return { status: 'unchecked', findings, reason: `not judged: ${parsed.unjudged.join(', ')}` }
  return { status: 'ok', findings }
}
